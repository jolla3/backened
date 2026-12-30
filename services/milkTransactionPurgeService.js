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
const { isWalletLedgerType, getWalletMovementAmount } = require('../models/ledgerTypes');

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

// SMS history is immutable evidence. Purge only changes queued jobs to
// cancelled so the worker (which claims status=queued only) cannot send them
// after the linked milk transaction is removed. Provider usage is retained.
const isQueuedSmsToCancel = (job) => Boolean(job && job.status === 'queued');
const isSmsProcessingInFlight = (job) => Boolean(job && job.status === 'processing');

const buildSmsRetentionPlan = ({ smsJobs = [], smsUsage = [] } = {}) => {
  const queuedJobsToCancel = smsJobs.filter(isQueuedSmsToCancel);
  const processingJobs = smsJobs.filter(isSmsProcessingInFlight);
  const blockers = processingJobs.length ? [{
    code: 'SMS_PROCESSING_IN_PROGRESS',
    message: 'A linked SMS is actively processing at the provider boundary. Retry the purge after its outcome is recorded.',
  }] : [];
  return {
    queuedJobsToCancel,
    processingJobs,
    retainedJobs: smsJobs,
    retainedUsage: smsUsage,
    blockers,
  };
};

const buildSmsRetentionOperations = ({ jobs = [], cooperativeId, farmerId,
  transactionId, receiptNumber, developerId, reason, now = new Date() } = {}) =>
  jobs.map((job) => {
    const queued = isQueuedSmsToCancel(job);
    const existingMetadata = job.metadata && typeof job.metadata === 'object' ? job.metadata : {};
    const set = {
      updatedAt: now,
      metadata: {
        ...existingMetadata,
        purgeDisposition: {
          transactionId: idOf(transactionId),
          receiptNumber: receiptNumber || null,
          developerId: developerId ? String(developerId) : null,
          reason: String(reason || '').trim(),
          disposition: queued ? 'cancelled_queued' : 'retained_historical',
          markedAt: now.toISOString(),
        },
      },
    };
    if (queued) {
      set.status = 'cancelled';
      set.cancelledAt = now;
      set.cancellationReason = 'Linked milk transaction was permanently purged by a platform developer.';
    }
    return {
      updateOne: {
        // This status predicate races safely with the worker's atomic queued->processing claim.
        filter: { _id: job._id, cooperativeId, farmerId, status: job.status },
        update: { $set: set },
      },
    };
  });


const compareLedgerRows = (a, b) => {
  const aSeq = Number(a.postingSeq);
  const bSeq = Number(b.postingSeq);
  const aHasSeq = Number.isFinite(aSeq) && a.postingSeq != null;
  const bHasSeq = Number.isFinite(bSeq) && b.postingSeq != null;
  if (aHasSeq && bHasSeq && aSeq !== bSeq) {
    return aSeq - bSeq;
  }
  // Legacy rows have no postingSeq and always precede newly sequenced rows,
  // matching the legacy first-sequence initialization rule.
  if (aHasSeq !== bHasSeq) return aHasSeq ? 1 : -1;
  const aTime = new Date(a.timestamp).getTime();
  const bTime = new Date(b.timestamp).getTime();
  return (aTime - bTime) || idOf(a._id).localeCompare(idOf(b._id));
};

// Shared authoritative wallet classifier: legacy FEED_CASH_SALE/PAYMENT rows
// remain replayable audit events but contribute zero wallet movement.
const isWalletBalanceEntry = (row) => isWalletLedgerType(row?.type);

/**
 * Rebuild a farmer's running balances from the signed ledger movements.
 * The first persisted row supplies the opening balance (stored balance minus
 * its signed amount); all later rows are replayed chronologically.
 */
const buildLedgerReplay = ({ ledgerRows = [], removeLedgerIds = [], amountOverrides = new Map(), farmer = null }) => {
  const blockers = [];
  const sortedRows = [...ledgerRows].sort(compareLedgerRows);
  const removeIds = new Set(removeLedgerIds.map(idOf));
  const foundIds = new Set(sortedRows.map((row) => idOf(row._id)));
  for (const id of removeIds) {
    if (!foundIds.has(id)) addBlocker(blockers, 'LEDGER_ROW_MISSING', 'A ledger row selected for removal is missing from the farmer ledger.');
  }

  if (!sortedRows.length) {
    addBlocker(blockers, 'LEDGER_MISSING', 'The farmer has no ledger history from which to rebuild the balance.');
    return {
      blockers, openingBalance: null, existingFinalBalance: null, finalBalance: null,
      finalLedgerId: null, originalChainMismatchCount: 0, rowsToUpdate: [],
      survivingRowCount: 0,
    };
  }

  for (const row of sortedRows) {
    if (row.amount === null || row.amount === undefined || row.runningBalance === null || row.runningBalance === undefined ||
      !row.timestamp || !Number.isFinite(Number(row.amount)) || !Number.isFinite(Number(row.runningBalance)) ||
      !Number.isFinite(new Date(row.timestamp).getTime())) {
      addBlocker(blockers, 'LEDGER_MOVEMENT_INVALID', 'A farmer ledger row has an invalid amount, balance, or timestamp and cannot be replayed safely.');
    }
  }
  if (blockers.some((item) => item.code === 'LEDGER_MOVEMENT_INVALID')) {
    return {
      blockers, openingBalance: null, existingFinalBalance: null, finalBalance: null,
      finalLedgerId: null, originalChainMismatchCount: 0, rowsToUpdate: [],
      survivingRowCount: 0,
    };
  }

  const first = sortedRows[0];
  const openingBalance = round2(Number(first.runningBalance) - getWalletMovementAmount(first));
  let originalExpected = openingBalance;
  let originalChainMismatchCount = 0;
  for (const row of sortedRows) {
    originalExpected = round2(originalExpected + getWalletMovementAmount(row));
    if (!sameMoney(originalExpected, row.runningBalance)) originalChainMismatchCount += 1;
  }
  if (originalChainMismatchCount > 0) {
    addBlocker(blockers, 'LEDGER_CHAIN_MISMATCH',
      `${originalChainMismatchCount} existing ledger running-balance value(s) do not reconcile to the signed movements. Resolve the discrepancy before purging.`);
  }

  const existingLast = [...sortedRows].reverse().find(isWalletBalanceEntry) || null;
  const existingFinalBalance = existingLast
    ? round2(existingLast.runningBalance)
    : openingBalance;
  const expectedLastLedgerId = existingLast ? idOf(existingLast._id) : null;
  if (farmer && (!sameMoney(farmer.currentBalance, existingFinalBalance) ||
    idOf(farmer.lastLedgerId) !== expectedLastLedgerId)) {
    addBlocker(blockers, 'FARMER_BALANCE_PROJECTION_MISMATCH', 'Farmer currentBalance or lastLedgerId disagrees with the existing final ledger row.');
  }

  let projectedBalance = openingBalance;
  let finalLedgerId = null;
  let survivingRowCount = 0;
  const rowsToUpdate = [];
  for (const row of sortedRows) {
    const rowId = idOf(row._id);
    if (removeIds.has(rowId)) continue;
    const override = amountOverrides.get(rowId) || null;
    const nextAmount = override ? round2(override.amount) : round2(row.amount);
    const nextMovementAmount = override ? nextAmount : getWalletMovementAmount(row);
    projectedBalance = round2(projectedBalance + nextMovementAmount);
    const nextMetadataTransactionCount = override?.transactionCount;
    const amountChanged = !sameMoney(nextAmount, row.amount);
    const balanceChanged = !sameMoney(projectedBalance, row.runningBalance);
    const countChanged = Number.isInteger(nextMetadataTransactionCount) &&
      Number(row.metadata?.transactionCount) !== nextMetadataTransactionCount;
    if (amountChanged || balanceChanged || countChanged) {
      rowsToUpdate.push({
        _id: row._id,
        id: rowId,
        type: row.type,
        oldAmount: Number(row.amount),
        newAmount: nextAmount,
        oldRunningBalance: Number(row.runningBalance),
        newRunningBalance: projectedBalance,
        oldTransactionCount: Number.isInteger(Number(row.metadata?.transactionCount))
          ? Number(row.metadata.transactionCount) : null,
        newTransactionCount: Number.isInteger(nextMetadataTransactionCount) ? nextMetadataTransactionCount : null,
        updateAmount: amountChanged,
        updateTransactionCount: countChanged,
      });
    }
    if (isWalletBalanceEntry(row)) finalLedgerId = row._id;
    survivingRowCount += 1;
  }

  return {
    blockers, openingBalance, existingFinalBalance,
    finalBalance: round2(projectedBalance), finalLedgerId,
    originalChainMismatchCount, rowsToUpdate, survivingRowCount,
  };
};


const planMilkRateAdjustmentReversal = ({ targetAdjustments = [], adjustmentPeers = [],
  farmerLedgerRows = [], linkedLedgerRows = [], cooperativeId, farmerId }) => {
  const blockers = [];
  const adjustmentLedgerIds = [...new Set(targetAdjustments.map((row) => idOf(row.ledgerId)).filter(Boolean))];
  const amountOverrides = new Map();
  const ledgerRowsToDelete = [];
  const ledgerChanges = [];
  const targetIds = new Set(targetAdjustments.map((row) => idOf(row._id)));

  for (const adjustment of targetAdjustments) {
    if (!adjustment.ledgerId || !Number.isFinite(Number(adjustment.amount)) || Number(adjustment.amount) <= 0 ||
      idOf(adjustment.farmerId) !== idOf(farmerId) || idOf(adjustment.cooperativeId) !== idOf(cooperativeId) ||
      !adjustment.reconciliationId) {
      addBlocker(blockers, 'MILK_RATE_ADJUSTMENT_INVALID', 'A transaction rate-adjustment record has invalid amount or ownership references.');
    }
  }

  for (const ledgerId of adjustmentLedgerIds) {
    const ledgerRow = farmerLedgerRows.find((row) => idOf(row._id) === ledgerId);
    const allForLedger = adjustmentPeers.filter((row) => idOf(row.ledgerId) === ledgerId);
    const selectedForLedger = targetAdjustments.filter((row) => idOf(row.ledgerId) === ledgerId);
    const allAmount = round2(allForLedger.reduce((sum, row) => sum + Number(row.amount || 0), 0));
    const removedAmount = round2(selectedForLedger.reduce((sum, row) => sum + Number(row.amount || 0), 0));
    const remainingRows = allForLedger.filter((row) => !targetIds.has(idOf(row._id)));
    const remainingAmount = round2(remainingRows.reduce((sum, row) => sum + Number(row.amount || 0), 0));
    const referencesValid = allForLedger.every((row) => idOf(row.farmerId) === idOf(farmerId) &&
      idOf(row.cooperativeId) === idOf(cooperativeId) && Number.isFinite(Number(row.amount)) && Number(row.amount) > 0 &&
      idOf(row.reconciliationId) === idOf(ledgerRow?.metadata?.reconciliationId));
    if (!ledgerRow || idOf(ledgerRow.farmerId) !== idOf(farmerId) || idOf(ledgerRow.cooperativeId) !== idOf(cooperativeId) ||
      ledgerRow.type !== 'MANUAL_ADJUSTMENT' || ledgerRow.metadata?.source !== 'MILK_RATE_RECONCILIATION' ||
      !referencesValid || allForLedger.length !== Number(ledgerRow.metadata?.transactionCount) ||
      !sameMoney(ledgerRow.amount, allAmount) || selectedForLedger.length === 0 ||
      linkedLedgerRows.some((row) => idOf(row._id) === ledgerId)) {
      addBlocker(blockers, 'MILK_RATE_ADJUSTMENT_LEDGER_MISMATCH', 'A shared milk-rate adjustment credit cannot be reconciled exactly to its transaction-level adjustment records.');
      continue;
    }

    ledgerChanges.push({
      ledgerId,
      reconciliationId: idOf(selectedForLedger[0]?.reconciliationId),
      removedAmount,
      oldAmount: Number(ledgerRow.amount),
      newAmount: remainingRows.length ? remainingAmount : 0,
      oldTransactionCount: allForLedger.length,
      newTransactionCount: remainingRows.length,
    });
    if (!remainingRows.length) {
      ledgerRowsToDelete.push(ledgerRow);
    } else if (remainingAmount > 0) {
      amountOverrides.set(ledgerId, { amount: remainingAmount, transactionCount: remainingRows.length });
    } else {
      addBlocker(blockers, 'MILK_RATE_ADJUSTMENT_LEDGER_MISMATCH', 'Remaining rate-adjustment records do not produce a positive shared ledger credit.');
    }
  }

  return { blockers, adjustmentLedgerIds, amountOverrides, ledgerRowsToDelete, ledgerChanges };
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

  const farmerLedgerRows = farmer ? await withSession(Ledger.find({ cooperativeId, farmerId })
    .sort({ postingSeq: 1, timestamp: 1, _id: 1 }), session).lean() : [];
  const linkedLedgerRows = farmerLedgerRows.filter((row) => idOf(row.transactionId) === idOf(transaction._id));
  if (!linkedLedgerRows.length) {
    addBlocker(blockers, 'LEDGER_MISSING', 'No farmer ledger rows are linked to this transaction.');
  }
  const linkedCredits = linkedLedgerRows.filter((row) => row.type === 'MILK_CREDIT');
  if (linkedCredits.length !== 1) addBlocker(blockers, 'LEDGER_CREDIT_COUNT', 'Exactly one original MILK_CREDIT entry is required.');
  if (linkedLedgerRows.some((row) => !['MILK_CREDIT', 'REVERSAL'].includes(row.type))) {
    addBlocker(blockers, 'LEDGER_UNSUPPORTED_TYPE', 'Unsupported linked ledger rows prevent a safe purge.');
  }
  const linkedTotal = round2(linkedLedgerRows.reduce((sum, row) => sum + Number(row.amount || 0), 0));
  if (!sameMoney(linkedTotal, transaction.payout)) {
    addBlocker(blockers, 'LEDGER_PAYOUT_MISMATCH', 'Linked ledger movements do not reconcile to the transaction payout.');
  }
  if (linkedLedgerRows.some((row) => row.settlementId || row.batchId)) {
    addBlocker(blockers, 'LEDGER_SETTLEMENT_LINK', 'A linked ledger row references settlement or batch state.');
  }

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
  let settlementBatches = [];
  let settlements = [];
  let payments = [];
  if (!period) addBlocker(blockers, 'INVALID_COLLECTION_PERIOD', 'The collection business date is not a valid accounting month.');
  else {
    const affectedPeriodFilter = { $or: [
      { year: { $gt: period.year } },
      { year: period.year, month: { $gte: period.month } },
    ] };
    settlementBatches = await withSession(SettlementBatch.find({ cooperativeId, ...affectedPeriodFilter,
      status: { $nin: ['FAILED', 'CANCELLED'] } }).select('_id status year month'), session).lean();
    settlements = farmer ? await withSession(Settlement.find({ cooperativeId, farmerId, ...affectedPeriodFilter })
      .select('_id batchId year month status paymentStatus amountPaid ledgerEntryId'), session).lean() : [];
    if (settlements.length) {
      payments = await withSession(Payment.find({ cooperativeId, settlementId: { $in: settlements.map((row) => row._id) } })
        .select('_id settlementId batchId status method externalReference amount'), session).lean();
      addBlocker(blockers, 'FARMER_SETTLEMENT_SNAPSHOT_EXISTS', 'A farmer settlement snapshot exists for this or a later accounting period.');
    }
    if (settlementBatches.length) addBlocker(blockers, 'SETTLEMENT_BATCH_EXISTS', 'An active settlement batch exists for this or a later accounting period; its snapshot must not be made stale.');
  }
  const firstLinkedLedgerIndex = linkedLedgerRows.length
    ? farmerLedgerRows.findIndex((row) => idOf(row._id) === idOf(linkedLedgerRows[0]._id)) : -1;
  if (firstLinkedLedgerIndex >= 0 && farmerLedgerRows.slice(firstLinkedLedgerIndex + 1).some((row) => row.settlementId || row.batchId)) {
    addBlocker(blockers, 'LATER_SETTLEMENT_LEDGER_ACTIVITY', 'A later ledger movement is linked to settlement or batch state and cannot be rebased.');
  }
  const targetAdjustments = farmer ? await withSession(MilkRateAdjustment.find({ cooperativeId, transactionId: transaction._id })
    .select('_id reconciliationId ledgerId amount farmerId cooperativeId').sort({ createdAt: 1, _id: 1 }), session).lean() : [];
  const adjustmentLedgerIds = [...new Set(targetAdjustments.map((row) => idOf(row.ledgerId)).filter(Boolean))];
  const adjustmentPeers = adjustmentLedgerIds.length
    ? await withSession(MilkRateAdjustment.find({ cooperativeId, ledgerId: { $in: adjustmentLedgerIds } })
      .select('_id reconciliationId ledgerId amount farmerId cooperativeId transactionId').sort({ createdAt: 1, _id: 1 }), session).lean()
    : [];
  const adjustmentPlan = planMilkRateAdjustmentReversal({ targetAdjustments, adjustmentPeers,
    farmerLedgerRows, linkedLedgerRows, cooperativeId, farmerId });
  for (const item of adjustmentPlan.blockers) addBlocker(blockers, item.code, item.message);
  const ledgerRowsToDelete = [...linkedLedgerRows, ...adjustmentPlan.ledgerRowsToDelete];
  const amountOverrides = adjustmentPlan.amountOverrides;
  const rateAdjustmentLedgerChanges = adjustmentPlan.ledgerChanges;
  const uniqueDeleteRows = [...new Map(ledgerRowsToDelete.map((row) => [idOf(row._id), row])).values()];
  const ledgerReplay = buildLedgerReplay({
    ledgerRows: farmerLedgerRows,
    removeLedgerIds: uniqueDeleteRows.map((row) => row._id),
    amountOverrides,
    farmer: farmer || null,
  });
  for (const item of ledgerReplay.blockers) addBlocker(blockers, item.code, item.message);

  const smsOr = [
    { 'metadata.transactionId': String(transaction._id) },
    { 'metadata.receiptNumber': transaction.receipt_num },
  ];
  if (transaction.manualBatchId) smsOr.push({ 'metadata.missedCollectionBatchId': transaction.manualBatchId });
  const smsJobs = await withSession(OutboundSms.find({ cooperativeId, farmerId, $or: smsOr })
    .select('_id status retryCount processingStartedAt sentAt providerMessageId providerResponse metadata'), session).lean();
  const smsIds = smsJobs.map((row) => row._id);
  const smsUsage = smsIds.length ? await withSession(SmsUsageLedger.find({ smsJobId: { $in: smsIds } })
    .select('_id smsJobId status providerMessageId totalCost'), session).lean() : [];
  const smsRetention = buildSmsRetentionPlan({ smsJobs, smsUsage });
  for (const item of smsRetention.blockers) addBlocker(blockers, item.code, item.message);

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
    ledgerTimeline: farmerLedgerRows.map((row) => ({ id: idOf(row._id), type: row.type, amount: row.amount,
      runningBalance: row.runningBalance, timestamp: iso(row.timestamp), transactionId: idOf(row.transactionId),
      settlementId: idOf(row.settlementId), batchId: idOf(row.batchId) })),
    ledgerReplay: { openingBalance: ledgerReplay.openingBalance, existingFinalBalance: ledgerReplay.existingFinalBalance,
      finalBalance: ledgerReplay.finalBalance, finalLedgerId: idOf(ledgerReplay.finalLedgerId),
      originalChainMismatchCount: ledgerReplay.originalChainMismatchCount,
      rowsToUpdate: ledgerReplay.rowsToUpdate.map((row) => ({ id: row.id, oldAmount: row.oldAmount,
        newAmount: row.newAmount, oldRunningBalance: row.oldRunningBalance, newRunningBalance: row.newRunningBalance,
        newTransactionCount: row.newTransactionCount })) },
    settlementBatches: settlementBatches.map((row) => ({ id: idOf(row._id), status: row.status, year: row.year, month: row.month })),
    settlements: settlements.map((row) => ({ id: idOf(row._id), batchId: idOf(row.batchId), year: row.year, month: row.month,
      status: row.status, paymentStatus: row.paymentStatus, amountPaid: row.amountPaid, ledgerEntryId: idOf(row.ledgerEntryId) })),
    payments: payments.map((row) => ({ id: idOf(row._id), status: row.status, method: row.method, externalReference: row.externalReference, amount: row.amount })),
    targetAdjustments: targetAdjustments.map((row) => ({ id: idOf(row._id), ledgerId: idOf(row.ledgerId), amount: row.amount,
      reconciliationId: idOf(row.reconciliationId) })),
    adjustmentPeers: adjustmentPeers.map((row) => ({ id: idOf(row._id), ledgerId: idOf(row.ledgerId),
      reconciliationId: idOf(row.reconciliationId), transactionId: idOf(row.transactionId),
      amount: row.amount, farmerId: idOf(row.farmerId), cooperativeId: idOf(row.cooperativeId) })),
    rateAdjustmentLedgerChanges,
    siblings: siblings.map((row) => ({ id: idOf(row._id), receipt: row.receipt_num })),
    sms: smsJobs.map((row) => ({ id: idOf(row._id), status: row.status, retryCount: row.retryCount,
      processingStartedAt: iso(row.processingStartedAt), sentAt: iso(row.sentAt),
      providerMessageId: row.providerMessageId || null, providerResponse: row.providerResponse || null,
      metadata: row.metadata || {} })),
    smsUsage: smsUsage.map((row) => ({ id: idOf(row._id), smsJobId: idOf(row.smsJobId), status: row.status, totalCost: row.totalCost })),
    blockers: blockers.map((row) => row.code).sort(),
  };
  const previewHash = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const warnings = smsJobs.length || smsUsage.length ? [{
    code: 'SMS_HISTORY_RETAINED',
    message: 'All linked SMS job and provider-usage records are retained. Queued jobs will be cancelled; an actively processing job must finish first.',
  }] : [];
  return { transaction, farmer, porter, linkedLedgerRows, farmerLedgerRows, ledgerReplay,
    ledgerRowsToDelete: uniqueDeleteRows, adjustmentsToDelete: targetAdjustments,
    rateAdjustmentLedgerChanges, settlementBatches, settlements, payments,
    targetAdjustments, adjustmentPeers, siblings, smsJobs, smsUsage, smsRetention, blockers, warnings, previewHash,
    currentPorterLitres, currentPorterCount, transactionLitres };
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
    ledgerRowsToDelete: plan.ledgerRowsToDelete.map((row) => ({ id: idOf(row._id), type: row.type, amount: row.amount, runningBalance: row.runningBalance })),
    ledgerRowsToRecalculate: plan.ledgerReplay.rowsToUpdate.map((row) => ({ id: row.id, type: row.type,
      oldRunningBalance: row.oldRunningBalance, newRunningBalance: row.newRunningBalance,
      oldAmount: row.updateAmount ? row.oldAmount : undefined, newAmount: row.updateAmount ? row.newAmount : undefined })),
    ledgerRowsToRecalculateCount: plan.ledgerReplay.rowsToUpdate.length,
    originalLedgerChainMismatchCount: plan.ledgerReplay.originalChainMismatchCount,
    farmerBalanceBefore: Number(plan.farmer?.currentBalance || 0), farmerBalanceAfter: plan.ledgerReplay.finalBalance,
    porterTotalsBefore: plan.porter ? { litresCollected: plan.currentPorterLitres, transactionsCount: plan.currentPorterCount } : null,
    porterTotalsAfter: plan.porter ? { litresCollected: round3(plan.currentPorterLitres - plan.transactionLitres), transactionsCount: plan.currentPorterCount - 1 } : null,
    smsJobs: plan.smsJobs.map((row) => ({ id: idOf(row._id), status: row.status })),
    smsJobsToCancel: plan.smsRetention.queuedJobsToCancel.map((row) => idOf(row._id)),
    smsProcessingJobCount: plan.smsRetention.processingJobs.length,
    smsJobRecordsToRetainCount: plan.smsRetention.retainedJobs.length,
    smsUsageRecordsToRetainCount: plan.smsRetention.retainedUsage.length,
    settlementBatch: plan.settlementBatches[0] ? { id: idOf(plan.settlementBatches[0]._id), status: plan.settlementBatches[0].status,
      year: plan.settlementBatches[0].year, month: plan.settlementBatches[0].month } : null,
    settlementBatchCount: plan.settlementBatches.length,
    settlement: plan.settlements[0] ? { id: idOf(plan.settlements[0]._id), status: plan.settlements[0].status,
      paymentStatus: plan.settlements[0].paymentStatus, year: plan.settlements[0].year, month: plan.settlements[0].month } : null,
    settlements: plan.settlements.map((row) => ({ id: idOf(row._id), year: row.year, month: row.month, status: row.status, paymentStatus: row.paymentStatus })),
    paymentCount: plan.payments.length,
    milkRateAdjustment: plan.adjustmentsToDelete[0] ? idOf(plan.adjustmentsToDelete[0]._id) : null,
    milkRateAdjustmentsToRemove: plan.adjustmentsToDelete.map((row) => ({ id: idOf(row._id), amount: row.amount })),
    milkRateAdjustmentLedgerChanges: plan.rateAdjustmentLedgerChanges,
    manualBatchEntryCount: plan.siblings.length,
  },
  warnings: plan.warnings,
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
      const farmerUpdated = await updateFarmerBalance(plan.farmer._id, plan.ledgerReplay.finalBalance,
        plan.ledgerReplay.finalLedgerId, session, {
          cooperativeId: plan.transaction.cooperativeId,
          currentBalance: plan.farmer.currentBalance,
          lastLedgerId: plan.farmer.lastLedgerId || null,
        });
      if (!farmerUpdated) {
        const error = new Error('Farmer wallet changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
      }

      const ledgerDeleteIds = plan.ledgerRowsToDelete.map((row) => row._id);
      const ledgerDeleted = ledgerDeleteIds.length ? await Ledger.deleteMany({ _id: { $in: ledgerDeleteIds },
        cooperativeId: plan.transaction.cooperativeId, farmerId: plan.transaction.farmer_id }, { session }) : { deletedCount: 0 };
      if (ledgerDeleted.deletedCount !== ledgerDeleteIds.length) {
        const error = new Error('A selected linked ledger row changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
      }

      const ledgerUpdates = plan.ledgerReplay.rowsToUpdate.map((row) => {
        const set = { runningBalance: row.newRunningBalance };
        const filter = { _id: row._id, cooperativeId: plan.transaction.cooperativeId,
          farmerId: plan.transaction.farmer_id, amount: row.oldAmount, runningBalance: row.oldRunningBalance };
        if (row.updateAmount) set.amount = row.newAmount;
        if (row.updateTransactionCount) {
          set['metadata.transactionCount'] = row.newTransactionCount;
          filter['metadata.transactionCount'] = row.oldTransactionCount;
        }
        return { updateOne: { filter, update: { $set: set } } };
      });
      if (ledgerUpdates.length) {
        const updated = await Ledger.bulkWrite(ledgerUpdates, { session, ordered: true });
        if (updated.matchedCount !== ledgerUpdates.length) {
          const error = new Error('Farmer ledger changed during balance replay.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
        }
      }

      const adjustmentIds = plan.adjustmentsToDelete.map((row) => row._id);
      const adjustmentsDeleted = adjustmentIds.length ? await MilkRateAdjustment.deleteMany({ _id: { $in: adjustmentIds },
        cooperativeId: plan.transaction.cooperativeId, transactionId: plan.transaction._id }, { session }) : { deletedCount: 0 };
      if (adjustmentsDeleted.deletedCount !== adjustmentIds.length) {
        const error = new Error('Milk-rate adjustment evidence changed during purge.'); error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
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

      const queuedSmsJobs = plan.smsRetention.queuedJobsToCancel;
      const cancellationAt = new Date();
      const smsRetentionOps = buildSmsRetentionOperations({
        jobs: plan.smsJobs,
        cooperativeId: plan.transaction.cooperativeId,
        farmerId: plan.transaction.farmer_id,
        transactionId: plan.transaction._id,
        receiptNumber: plan.transaction.receipt_num,
        developerId,
        reason,
        now: cancellationAt,
      });
      let cancelledSmsCount = 0;
      if (smsRetentionOps.length) {
        const smsUpdated = await OutboundSms.bulkWrite(smsRetentionOps, { session, ordered: true });
        cancelledSmsCount = queuedSmsJobs.length;
        if (smsUpdated.modifiedCount !== smsRetentionOps.length || smsUpdated.matchedCount !== smsRetentionOps.length) {
          const error = new Error('A linked SMS job changed during purge. Refresh the preview after its delivery state is stable.');
          error.code = 'PURGE_CONCURRENCY_CONFLICT'; error.statusCode = 409; throw error;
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
          deletedLedgerEntryIds: ledgerDeleteIds.map((id) => idOf(id)),
          deletedMilkRateAdjustmentIds: adjustmentIds.map((id) => idOf(id)),
          rateAdjustmentLedgerChanges: plan.rateAdjustmentLedgerChanges,
          rebasedLedgerEntries: plan.ledgerReplay.rowsToUpdate.map((row) => ({ id: row.id,
            oldAmount: row.updateAmount ? row.oldAmount : null, newAmount: row.updateAmount ? row.newAmount : null,
            oldRunningBalance: row.oldRunningBalance, newRunningBalance: row.newRunningBalance })),
          ledgerReplay: { openingBalance: plan.ledgerReplay.openingBalance,
            originalChainMismatchCount: plan.ledgerReplay.originalChainMismatchCount,
            updatedRowCount: plan.ledgerReplay.rowsToUpdate.length },
          cancelledQueuedSmsJobIds: queuedSmsJobs.map((row) => idOf(row._id)),
          retainedSmsJobIds: plan.smsJobs.map((row) => idOf(row._id)),
          retainedSmsUsageRecordIds: plan.smsUsage.map((row) => idOf(row._id)),
          before: { farmerBalance: oldBalance, porterLitresCollected: oldPorterLitres, porterTransactionsCount: oldPorterCount },
          after: { farmerBalance: plan.ledgerReplay.finalBalance, farmerLastLedgerId: idOf(plan.ledgerReplay.finalLedgerId),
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
        deletedLedgerEntryCount: ledgerDeleted.deletedCount, deletedMilkRateAdjustmentCount: adjustmentsDeleted.deletedCount,
        rebalancedLedgerRowCount: plan.ledgerReplay.rowsToUpdate.length,
        cancelledQueuedSmsJobCount: cancelledSmsCount,
        retainedSmsJobCount: plan.smsRetention.retainedJobs.length,
        retainedSmsUsageRecordCount: plan.smsRetention.retainedUsage.length,
        farmerBalanceBefore: oldBalance, farmerBalanceAfter: plan.ledgerReplay.finalBalance,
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
  normalizeSelector, getAccountingPeriod, isQueuedSmsToCancel, isSmsProcessingInFlight,
  buildSmsRetentionPlan, buildSmsRetentionOperations, buildLedgerReplay,
  planMilkRateAdjustmentReversal, getWalletMovementAmount, round3 };
