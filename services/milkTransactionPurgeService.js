const mongoose = require('mongoose');
const crypto = require('crypto');
const Transaction = require('../models/transaction');
const Ledger = require('../models/ledger');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const SettlementBatch = require('../models/SettlementBatch');
const Settlement = require('../models/settlement');
const Payment = require('../models/payment');
const MilkRateAdjustment = require('../models/milkRateAdjustment');
const OutboundSms = require('../models/OutboundSms');
const SmsUsageLedger = require('../models/SmsUsageLedger');
const AuditLog = require('../models/auditLog');
const { updateFarmerBalance } = require('../utils/ledgerUtils');

const idOf = (value) => value == null ? null : String(value._id || value);
const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
const round3 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 1000) / 1000;
const sameMoney = (a, b) => Math.abs(round2(a) - round2(b)) < 0.01;
const withSession = (query, session) => session ? query.session(session) : query;
const iso = (value) => value ? new Date(value).toISOString() : null;
const addBlocker = (items, code, message) => {
  if (!items.some((item) => item.code === code)) items.push({ code, message });
};

const normalizeSelector = ({ transactionId, receiptNumber } = {}) => {
  const hasId = typeof transactionId === 'string' && transactionId.trim().length > 0;
  const hasReceipt = typeof receiptNumber === 'string' && receiptNumber.trim().length > 0;
  if (hasId === hasReceipt) {
    const error = new Error('Provide exactly one transactionId or receiptNumber.');
    error.code = 'INVALID_PURGE_SELECTOR'; error.statusCode = 400; throw error;
  }
  if (hasId) {
    const value = transactionId.trim();
    if (!mongoose.Types.ObjectId.isValid(value)) {
      const error = new Error('transactionId must be a valid transaction ObjectId.');
      error.code = 'INVALID_TRANSACTION_ID'; error.statusCode = 400; throw error;
    }
    return { _id: new mongoose.Types.ObjectId(value) };
  }
  return { receipt_num: receiptNumber.trim() };
};

const getAccountingPeriod = (date) => {
  const match = /^([0-9]{4})-([0-9]{2})-[0-9]{2}$/.exec(String(date || ''));
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return null;
  return { year: Number(match[1]), month: Number(match[2]) };
};

const isRemovableUnsentSms = (job) => Boolean(job && job.status === 'queued' &&
  Number(job.retryCount || 0) === 0 && !job.processingStartedAt && !job.sentAt &&
  !job.providerMessageId && !job.providerResponse);

const evaluateLedgerTail = ({ linkedLedgerRows = [], latestLedgerRows = [], priorLedger = null, farmer = {}, transactionPayout = 0 }) => {
  const blockers = [];
  if (!linkedLedgerRows.length) {
    addBlocker(blockers, 'LEDGER_MISSING', 'No farmer ledger rows are linked to this transaction.');
    return { blockers, rollbackBalance: null, rollbackLedgerId: null };
  }
  const credits = linkedLedgerRows.filter((row) => row.type === 'MILK_CREDIT');
  if (credits.length !== 1) addBlocker(blockers, 'LEDGER_CREDIT_COUNT', 'Exactly one original MILK_CREDIT entry is required.');
  if (linkedLedgerRows.some((row) => !['MILK_CREDIT', 'REVERSAL'].includes(row.type))) {
    addBlocker(blockers, 'LEDGER_UNSUPPORTED_TYPE', 'Unsupported linked ledger rows prevent a safe purge.');
  }
  const total = round2(linkedLedgerRows.reduce((sum, row) => sum + Number(row.amount || 0), 0));
  if (!sameMoney(total, transactionPayout)) addBlocker(blockers, 'LEDGER_PAYOUT_MISMATCH', 'Linked ledger movements do not reconcile to the transaction payout.');
  const linkedIds = linkedLedgerRows.map((row) => idOf(row._id));
  const latestIds = [...latestLedgerRows].reverse().map((row) => idOf(row._id));
  if (linkedIds.length !== latestIds.length || linkedIds.some((id, index) => id !== latestIds[index])) {
    addBlocker(blockers, 'LATER_LEDGER_ACTIVITY', 'Later or interleaved farmer wallet activity exists; downstream running balances will not be rewritten.');
  }
  let expected = round2(priorLedger?.runningBalance || 0);
  for (const row of linkedLedgerRows) {
    expected = round2(expected + Number(row.amount || 0));
    if (!sameMoney(expected, row.runningBalance)) {
      addBlocker(blockers, 'LEDGER_CHAIN_MISMATCH', 'The linked ledger running-balance chain is inconsistent.');
      break;
    }
  }
  const latest = latestLedgerRows[0];
  if (latest && (!sameMoney(farmer.currentBalance, latest.runningBalance) || idOf(farmer.lastLedgerId) !== idOf(latest._id))) {
    addBlocker(blockers, 'FARMER_BALANCE_PROJECTION_MISMATCH', 'Farmer currentBalance or lastLedgerId disagrees with the latest ledger row.');
  }
  return { blockers, rollbackBalance: round2(priorLedger?.runningBalance || 0), rollbackLedgerId: priorLedger?._id || null };
};

const buildPlan = async (selector, session = null) => {
  const transaction = await withSession(Transaction.findOne(normalizeSelector(selector)), session).lean();
  if (!transaction) {
    const error = new Error('Milk transaction was not found.'); error.code = 'TRANSACTION_NOT_FOUND'; error.statusCode = 404; throw error;
  }
  if (transaction.type !== 'milk' || transaction.status !== 'completed') {
    const error = new Error('Only completed milk transactions can be purged.'); error.code = 'PURGE_TARGET_NOT_ELIGIBLE'; error.statusCode = 409; throw error;
  }

  const blockers = [];
  const cooperativeId = transaction.cooperativeId;
  const farmerId = transaction.farmer_id;
  const farmer = await withSession(Farmer.findOne({ _id: farmerId, cooperativeId })
    .select('name farmer_code currentBalance lastLedgerId cooperativeId'), session).lean();
  const porter = transaction.porter_id ? await withSession(Porter.findOne({ _id: transaction.porter_id, cooperativeId })
    .select('name totals cooperativeId'), session).lean() : null;
  if (!farmer) addBlocker(blockers, 'FARMER_RELATIONSHIP_MISSING', 'The linked farmer is missing or belongs to another cooperative.');
  if (transaction.porter_id && !porter) addBlocker(blockers, 'PORTER_RELATIONSHIP_MISSING', 'The linked porter is missing or belongs to another cooperative.');

  const linkedLedgerRows = farmer ? await withSession(Ledger.find({ cooperativeId, farmerId, transactionId: transaction._id })
    .sort({ timestamp: 1, _id: 1 }), session).lean() : [];
  const latestLedgerRows = farmer && linkedLedgerRows.length ? await withSession(Ledger.find({ cooperativeId, farmerId })
    .sort({ timestamp: -1, _id: -1 }).limit(linkedLedgerRows.length), session).lean() : [];
  const priorLedger = farmer && linkedLedgerRows.length ? await withSession(Ledger.findOne({
    cooperativeId, farmerId, _id: { $nin: linkedLedgerRows.map((row) => row._id) },
  }).sort({ timestamp: -1, _id: -1 }), session).lean() : null;
  const ledgerCheck = evaluateLedgerTail({ linkedLedgerRows, latestLedgerRows, priorLedger, farmer: farmer || {}, transactionPayout: transaction.payout });
  for (const item of ledgerCheck.blockers) addBlocker(blockers, item.code, item.message);

  const porterTotals = porter?.totals || {};
  const currentPorterLitres = round3(porterTotals.litresCollected || 0);
  const currentPorterCount = Number(porterTotals.transactionsCount || 0);
  const transactionLitres = round3(transaction.litres || 0);
  if (porter && (currentPorterLitres + 0.0001 < transactionLitres || currentPorterCount < 1)) {
    addBlocker(blockers, 'PORTER_TOTALS_INSUFFICIENT', 'Porter aggregate counters cannot be reduced without becoming negative.');
  }

  let siblings = [];
  if (transaction.manualBatchId) {
    siblings = await withSession(Transaction.find({ cooperativeId, manualBatchId: transaction.manualBatchId, type: 'milk' })
      .select('_id receipt_num manualBatchSize'), session).lean();
    if (siblings.length > 1 || Number(transaction.manualBatchSize || 0) > 1) {
      addBlocker(blockers, 'MULTI_ENTRY_MANUAL_BATCH', 'A shared missed-collection receipt/SMS covers multiple entries; individual purge is blocked.');
    }
  }

  const periodMatch = /^([0-9]{4})-([0-9]{2})-[0-9]{2}$/.exec(String(transaction.collectionDate || ''));
  const period = periodMatch && Number(periodMatch[2]) >= 1 && Number(periodMatch[2]) <= 12
    ? { year: Number(periodMatch[1]), month: Number(periodMatch[2]) } : null;
  let settlementBatch = null;
  let settlement = null;
  let payments = [];
  if (!period) addBlocker(blockers, 'INVALID_COLLECTION_PERIOD', 'The collection business date is not a valid accounting month.');
  else {
    settlementBatch = await withSession(SettlementBatch.findOne({ cooperativeId, year: period.year, month: period.month,
      status: { $nin: ['FAILED', 'CANCELLED'] } }).select('_id status year month'), session).lean();
    settlement = farmer ? await withSession(Settlement.findOne({ cooperativeId, farmerId, year: period.year, month: period.month })
      .select('_id batchId status paymentStatus amountPaid ledgerEntryId'), session).lean() : null;
    if (settlement) {
      payments = await withSession(Payment.find({ cooperativeId, settlementId: settlement._id })
        .select('_id status method externalReference amount'), session).lean();
      addBlocker(blockers, 'FARMER_SETTLEMENT_SNAPSHOT_EXISTS', 'A farmer settlement snapshot exists for this accounting month.');
    }
    if (settlementBatch) addBlocker(blockers, 'SETTLEMENT_BATCH_EXISTS', 'A settlement batch exists for this accounting month; its snapshot must not be made stale.');
  }
  if (linkedLedgerRows.some((row) => row.settlementId || row.batchId)) {
    addBlocker(blockers, 'LEDGER_SETTLEMENT_LINK', 'A linked ledger row references settlement or batch state.');
  }

  const adjustment = await withSession(MilkRateAdjustment.findOne({ cooperativeId, transactionId: transaction._id })
    .select('_id reconciliationId ledgerId amount'), session).lean();
  if (adjustment) addBlocker(blockers, 'MILK_RATE_ADJUSTMENT_EXISTS', 'A milk-rate reconciliation adjustment references this transaction.');

  const smsOr = [
    { 'metadata.transactionId': String(transaction._id) },
    { 'metadata.receiptNumber': transaction.receipt_num },
  ];
  if (transaction.manualBatchId) smsOr.push({ 'metadata.missedCollectionBatchId': transaction.manualBatchId });
  const smsJobs = await withSession(OutboundSms.find({ cooperativeId, farmerId, $or: smsOr })
    .select('_id status retryCount processingStartedAt sentAt providerMessageId providerResponse'), session).lean();
  const smsIds = smsJobs.map((row) => row._id);
  const smsUsage = smsIds.length ? await withSession(SmsUsageLedger.find({ smsJobId: { $in: smsIds } })
    .select('_id smsJobId status providerMessageId totalCost'), session).lean() : [];
  if (smsUsage.length) addBlocker(blockers, 'SMS_PROVIDER_USAGE_EXISTS', 'SMS provider usage/billing evidence exists and must be retained.');
  if (smsJobs.some((row) => !isRemovableUnsentSms(row))) {
    addBlocker(blockers, 'SMS_NOT_PROVABLY_UNSENT', 'A linked SMS is not demonstrably queued and untouched by the provider.');
  }

  const snapshot = {
    transaction: { id: idOf(transaction._id), receipt: transaction.receipt_num, cooperativeId: idOf(cooperativeId),
      farmerId: idOf(farmerId), porterId: idOf(transaction.porter_id), type: transaction.type, status: transaction.status,
      litres: transaction.litres, payout: transaction.payout, date: transaction.collectionDate, shift: transaction.collectionShift,
      batchId: transaction.manualBatchId || null, batchSize: transaction.manualBatchSize || null, idempotencyKey: transaction.idempotency_key || null,
      deviceId: transaction.device_id || null, deviceSeqNum: transaction.device_seq_num ?? null },
    farmer: farmer ? { id: idOf(farmer._id), balance: farmer.currentBalance, lastLedgerId: idOf(farmer.lastLedgerId) } : null,
    porter: porter ? { id: idOf(porter._id), litres: porterTotals.litresCollected || 0, count: porterTotals.transactionsCount || 0 } : null,
    linkedLedger: linkedLedgerRows.map((row) => ({ id: idOf(row._id), type: row.type, amount: row.amount,
      runningBalance: row.runningBalance, timestamp: iso(row.timestamp), settlementId: idOf(row.settlementId), batchId: idOf(row.batchId) })),
    latestLedger: latestLedgerRows.map((row) => idOf(row._id)),
    priorLedger: priorLedger ? { id: idOf(priorLedger._id), balance: priorLedger.runningBalance } : null,
    settlementBatch: settlementBatch ? { id: idOf(settlementBatch._id), status: settlementBatch.status } : null,
    settlement: settlement ? { id: idOf(settlement._id), status: settlement.status, paymentStatus: settlement.paymentStatus, amountPaid: settlement.amountPaid } : null,
    payments: payments.map((row) => ({ id: idOf(row._id), status: row.status, method: row.method, externalReference: row.externalReference, amount: row.amount })),
    adjustment: adjustment ? { id: idOf(adjustment._id), ledgerId: idOf(adjustment.ledgerId) } : null,
    siblings: siblings.map((row) => ({ id: idOf(row._id), receipt: row.receipt_num })),
    sms: smsJobs.map((row) => ({ id: idOf(row._id), status: row.status, retryCount: row.retryCount,
      processingStartedAt: iso(row.processingStartedAt), sentAt: iso(row.sentAt), providerMessageId: row.providerMessageId || null })),
    smsUsage: smsUsage.map((row) => ({ id: idOf(row._id), smsJobId: idOf(row.smsJobId), status: row.status, totalCost: row.totalCost })),
    blockers: blockers.map((row) => row.code).sort(),
  };
  const previewHash = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return { transaction, farmer, porter, linkedLedgerRows, priorLedger, ledgerCheck, settlementBatch,
    settlement, payments, adjustment, siblings, smsJobs, smsUsage, blockers, previewHash,
    currentPorterLitres, currentPorterCount, transactionLitres,
    rollbackBalance: ledgerCheck.rollbackBalance, rollbackLedgerId: ledgerCheck.rollbackLedgerId };
};

const presentPlan = (plan) => ({
  eligible: plan.blockers.length === 0,
  previewHash: plan.previewHash,
  target: {
    transactionId: idOf(plan.transaction._id), receiptNumber: plan.transaction.receipt_num,
    cooperativeId: idOf(plan.transaction.cooperativeId),
    farmer: plan.farmer ? { id: idOf(plan.farmer._id), name: plan.farmer.name, farmerCode: plan.farmer.farmer_code || null } : null,
    porter: plan.porter ? { id: idOf(plan.porter._id), name: plan.porter.name } : null,
    collectionDate: plan.transaction.collectionDate, collectionShift: plan.transaction.collectionShift,
    litres: plan.transaction.litres, payout: plan.transaction.payout, entryMethod: plan.transaction.entryMethod || null,
  },
  impact: {
    ledgerRowsToDelete: plan.linkedLedgerRows.map((row) => ({ id: idOf(row._id), type: row.type, amount: row.amount, runningBalance: row.runningBalance })),
    farmerBalanceBefore: Number(plan.farmer?.currentBalance || 0), farmerBalanceAfter: plan.rollbackBalance,
    porterTotalsBefore: plan.porter ? { litresCollected: plan.currentPorterLitres, transactionsCount: plan.currentPorterCount } : null,
    porterTotalsAfter: plan.porter ? { litresCollected: round3(plan.currentPorterLitres - plan.transactionLitres), transactionsCount: plan.currentPorterCount - 1 } : null,
    smsJobs: plan.smsJobs.map((row) => ({ id: idOf(row._id), status: row.status })),
    smsJobsToRemove: plan.smsJobs.filter(isRemovableUnsentSms).map((row) => idOf(row._id)),
    settlementBatch: plan.settlementBatch ? { id: idOf(plan.settlementBatch._id), status: plan.settlementBatch.status } : null,
    settlement: plan.settlement ? { id: idOf(plan.settlement._id), status: plan.settlement.status, paymentStatus: plan.settlement.paymentStatus } : null,
    paymentCount: plan.payments.length, milkRateAdjustment: plan.adjustment ? idOf(plan.adjustment._id) : null,
    manualBatchEntryCount: plan.siblings.length,
  },
  blockers: plan.blockers,
});

const previewMilkTransactionPurge = async (selector) => presentPlan(await buildPlan(selector));

const executeMilkTransactionPurge = async ({ transactionId, previewHash, receiptNumber, confirmReceiptNumber,
  reason, developerId, ipAddress, userAgent }) => {
  if (!mongoose.Types.ObjectId.isValid(String(transactionId || ''))) {
    const error = new Error('A valid transactionId is required.'); error.code = 'INVALID_TRANSACTION_ID'; error.statusCode = 400; throw error;
  }
  if (typeof previewHash !== 'string' || !/^[a-f0-9]{64}$/i.test(previewHash)) {
    const error = new Error('A valid previewHash is required.'); error.code = 'INVALID_PREVIEW_HASH'; error.statusCode = 400; throw error;
  }
  if (typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500) {
    const error = new Error('A reason of 5 to 500 characters is required.'); error.code = 'PURGE_REASON_REQUIRED'; error.statusCode = 400; throw error;
  }
  if (typeof receiptNumber !== 'string' || !receiptNumber.trim() || receiptNumber.trim() !== String(confirmReceiptNumber || '').trim()) {
    const error = new Error('Type the exact receipt number from the preview to confirm.'); error.code = 'RECEIPT_CONFIRMATION_MISMATCH'; error.statusCode = 400; throw error;
  }

  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const plan = await buildPlan({ transactionId }, session);
      if (plan.previewHash !== previewHash || plan.transaction.receipt_num !== receiptNumber.trim()) {
        const error = new Error('Preview is stale. Fetch and review a new preview.'); error.code = 'STALE_PURGE_PREVIEW'; error.statusCode = 409; throw error;
      }
      if (plan.blockers.length) {
        const error = new Error('Transaction has dependencies that make permanent purge unsafe.');
        error.code = 'PURGE_BLOCKED'; error.statusCode = 409; error.blockers = plan.blockers; throw error;
      }

      const oldBalance = Number(plan.farmer.currentBalance || 0);
      const oldPorterLitres = plan.currentPorterLitres;
      const oldPorterCount = plan.currentPorterCount;
      const txDeleted = await Transaction.deleteOne({ _id: plan.transaction._id,
        receipt_num: plan.transaction.receipt_num, cooperativeId: plan.transaction.cooperativeId,
        type: 'milk', status: 'completed' }, { session });
      if (txDeleted.deletedCount !== 1) {
        const error = new Error('Transaction changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
      }
      const ledgerDeleted = await Ledger.deleteMany({ _id: { $in: plan.linkedLedgerRows.map((row) => row._id) },
        transactionId: plan.transaction._id, cooperativeId: plan.transaction.cooperativeId,
        farmerId: plan.transaction.farmer_id }, { session });
      if (ledgerDeleted.deletedCount !== plan.linkedLedgerRows.length) {
        const error = new Error('Linked ledger rows changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
      }

      const farmerUpdated = await updateFarmerBalance(plan.farmer._id, plan.rollbackBalance,
        plan.rollbackLedgerId, session, { currentBalance: plan.farmer.currentBalance, lastLedgerId: plan.farmer.lastLedgerId || null });
      if (!farmerUpdated) {
        const error = new Error('Farmer wallet changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
      }

      if (plan.porter) {
        const porterUpdated = await Porter.updateOne({ _id: plan.porter._id,
          cooperativeId: plan.transaction.cooperativeId,
          'totals.litresCollected': plan.porter.totals?.litresCollected || 0,
          'totals.transactionsCount': plan.porter.totals?.transactionsCount || 0 }, {
          $inc: { 'totals.litresCollected': -plan.transactionLitres, 'totals.transactionsCount': -1 },
        }, { session });
        if (porterUpdated.modifiedCount !== 1) {
          const error = new Error('Porter totals changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
        }
      }

      const removableSmsIds = plan.smsJobs.filter(isRemovableUnsentSms).map((row) => row._id);
      let deletedSmsCount = 0;
      if (removableSmsIds.length) {
        const smsDeleted = await OutboundSms.deleteMany({ _id: { $in: removableSmsIds },
          cooperativeId: plan.transaction.cooperativeId, farmerId: plan.transaction.farmer_id,
          status: 'queued', retryCount: 0, processingStartedAt: null,
          sentAt: null, providerMessageId: null, providerResponse: null }, { session });
        deletedSmsCount = smsDeleted.deletedCount;
        if (deletedSmsCount !== removableSmsIds.length) {
          const error = new Error('SMS queue changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
        }
      }

      const audit = {
        action: 'MILK_TRANSACTION_PURGED',
        metadata: {
          developerActorId: String(developerId || 'unknown'), transactionId: idOf(plan.transaction._id),
          receiptNumber: plan.transaction.receipt_num, cooperativeId: idOf(plan.transaction.cooperativeId),
          farmerId: idOf(plan.transaction.farmer_id), porterId: idOf(plan.transaction.porter_id), reason: reason.trim(),
          idempotencyKey: plan.transaction.idempotency_key || null,
          deviceId: plan.transaction.device_id || null,
          deviceSeqNum: plan.transaction.device_seq_num ?? null,
          deletedLedgerEntryIds: plan.linkedLedgerRows.map((row) => idOf(row._id)),
          deletedUnsentSmsJobIds: removableSmsIds.map((id) => idOf(id)),
          before: { farmerBalance: oldBalance, porterLitresCollected: oldPorterLitres, porterTransactionsCount: oldPorterCount },
          after: { farmerBalance: plan.rollbackBalance, farmerLastLedgerId: idOf(plan.rollbackLedgerId),
            porterLitresCollected: plan.porter ? round3(oldPorterLitres - plan.transactionLitres) : null,
            porterTransactionsCount: plan.porter ? oldPorterCount - 1 : null },
        },
        ipAddress: ipAddress || 'unknown', userAgent: userAgent || 'unknown', timestamp: new Date(),
      };
      if (mongoose.Types.ObjectId.isValid(String(developerId || ''))) audit.developerId = new mongoose.Types.ObjectId(String(developerId));
      const auditRows = await AuditLog.create([audit], { session });
      if (!auditRows || !auditRows[0]) {
        const error = new Error('Developer audit record failed; purge was rolled back.'); error.code = 'PURGE_AUDIT_FAILED'; error.statusCode = 500; throw error;
      }
      result = { purged: true, transactionId: idOf(plan.transaction._id), receiptNumber: plan.transaction.receipt_num,
        deletedLedgerEntryCount: ledgerDeleted.deletedCount, deletedUnsentSmsJobCount: deletedSmsCount,
        farmerBalanceBefore: oldBalance, farmerBalanceAfter: plan.rollbackBalance,
        porterTotalsBefore: plan.porter ? { litresCollected: oldPorterLitres, transactionsCount: oldPorterCount } : null,
        porterTotalsAfter: plan.porter ? { litresCollected: round3(oldPorterLitres - plan.transactionLitres), transactionsCount: oldPorterCount - 1 } : null,
        auditId: idOf(auditRows[0]._id) };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

module.exports = { previewMilkTransactionPurge, executeMilkTransactionPurge,
  normalizeSelector, getAccountingPeriod, isRemovableUnsentSms, evaluateLedgerTail, round3 };
