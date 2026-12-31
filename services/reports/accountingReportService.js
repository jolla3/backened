const mongoose = require('mongoose');
const Settlement = require('../../models/settlement');
const SettlementBatch = require('../../models/SettlementBatch');
const Payment = require('../../models/payment');
const Ledger = require('../../models/ledger');
const FeedRecoveryAllocation = require('../../models/feedRecoveryAllocation');
const FeedReturn = require('../../models/feedReturn');
const Transaction = require('../../models/transaction');
const Farmer = require('../../models/farmer');
const LiabilityAdjustment = require('../../models/liabilityAdjustment');
const Cooperative = require('../../models/cooperative');
const { WALLET_TYPES, SETTLEMENT_TYPES } = require('../../models/ledgerTypes');
const { getPeriodBounds, round2, addMonths } = require('../settlementMath');
const { getKenyaDateString } = require('../../utils/dateUtils');

const requireCoop = (cooperativeId) => {
  if (!cooperativeId || !mongoose.Types.ObjectId.isValid(cooperativeId)) {
    throw new Error('Invalid cooperativeId');
  }
  return new mongoose.Types.ObjectId(cooperativeId);
};

const toId = (value) => (mongoose.Types.ObjectId.isValid(value) ? new mongoose.Types.ObjectId(value) : value);

const monthMatch = (year, month) => {
  const y = parseInt(year, 10);
  const m = parseInt(month, 10);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
  return { year: y, month: m };
};

const emptyTotals = () => ({
  settlementCount: 0,
  v2LockedCount: 0,
  unbaselinedLegacyCount: 0,
  generatedCount: 0,
  mismatchCount: 0,
  settledCount: 0,
  totalEntitlement: 0,
  totalSettlementAmount: 0,
  totalWalletTransfer: 0,
  totalConfirmedPaid: 0,
  totalPendingReserved: 0,
  totalWrittenOffNet: 0,
  totalOutstandingLiability: 0,
  totalUnreservedLiability: 0,
  totalDebtCarry: 0,
  totalOpeningDebtCarry: 0,
  totalMilkEarnings: 0,
  totalFeedRecovery: 0,
  totalDeferredFeedRecovery: 0,
  totalOtherDeductions: 0,
});

const unstableLegacyFields = (s) => ({
  accountingVersion: 1,
  unbaselined: true,
  legacyFieldsAreNotCanonical: true,
  amountPayable: s.amountPayable ?? null,
  payableToFarmer: s.payableToFarmer ?? null,
  totalPayable: s.totalPayable ?? null,
  netPayable: s.netPayable ?? null,
  amountPaid: s.amountPaid ?? null,
});

const shapeSettlement = (s, {
  batchById = new Map(),
  transferBySettlement = new Map(),
  paymentBySettlement = new Map(),
} = {}) => {
  const id = String(s._id);
  const v2 = Number(s.accountingVersion) === 2;
  const locked = v2 && s.status === 'SETTLED';
  const batch = batchById.get(String(s.batchId));
  const transfer = transferBySettlement.get(id) || { amount: 0, count: 0 };
  const farmer = s.farmerId && typeof s.farmerId === 'object'
    ? {
        _id: s.farmerId._id,
        name: s.farmerId.name,
        farmer_code: s.farmerId.farmer_code,
        phone: s.farmerId.phone,
      }
    : null;

  if (!locked) {
    const base = {
      ...s,
      farmer,
      farmerName: farmer?.name || s.farmerSnapshot?.name || '',
      farmerCode: farmer?.farmer_code || s.farmerSnapshot?.code || '',
      isV2: v2,
      isLocked: false,
      batchStatus: batch?.status || null,
      walletTransferPosted: round2(transfer.amount),
      walletTransferAmount: round2(-transfer.amount),
      walletTransferRowCount: transfer.count,
      ...(v2
        ? {
            openingDebtCarry: round2(s.openingDebtCarry || 0),
            priorDebtCarry: round2(Math.max(-(Number(s.openingDebtCarry) || 0), 0)),
            milkEarnings: round2(s.milkEarnings || 0),
            feedRecovery: round2(s.feedRecovery || 0),
            otherDeductions: round2(s.otherDeductions || 0),
            settlementEntitlement: round2(s.settlementEntitlement || 0),
            settlementAmount: round2(s.settlementAmount || 0),
            deferredFeedRecovery: round2(s.deferredFeedRecovery || 0),
            debtCarry: round2(s.debtCarry || 0),
            amountPaid: null,
            pendingReserved: 0,
            writtenOffNet: 0,
            outstandingLiability: null,
            unreservedLiability: null,
            liabilityOpened: false,
          }
        : unstableLegacyFields(s)),
    };
    return base;
  }

  const settlementAmount = round2(Number(s.settlementAmount) || 0);
  const amountPaid = round2(Number(s.amountPaid) || 0);
  const pendingReserved = round2(Number(s.pendingReserved) || 0);
  const writtenOffNet = round2(Number(s.writtenOffNet) || 0);
  const outstandingLiability = round2(settlementAmount - amountPaid - writtenOffNet);
  const unreservedLiability = round2(Math.max(outstandingLiability - pendingReserved, 0));
  const overCommitted =
    amountPaid + pendingReserved + writtenOffNet > settlementAmount + 0.001 ||
    outstandingLiability < -0.001;
  const paymentAgg = paymentBySettlement.get(id);

  return {
    ...s,
    farmer,
    farmerName: farmer?.name || s.farmerSnapshot?.name || '',
    farmerCode: farmer?.farmer_code || s.farmerSnapshot?.code || '',
    isV2: true,
    isLocked: true,
    batchStatus: batch?.status || null,
    openingDebtCarry: round2(s.openingDebtCarry || 0),
    priorDebtCarry: round2(Math.max(-(Number(s.openingDebtCarry) || 0), 0)),
    milkEarnings: round2(s.milkEarnings || 0),
    milkEarningsExcludingFeed: round2(s.milkEarnings || 0),
    feedRecovery: round2(s.feedRecovery || 0),
    otherDeductions: round2(s.otherDeductions || 0),
    settlementEntitlement: round2(s.settlementEntitlement || 0),
    settlementAmount,
    deferredFeedRecovery: round2(s.deferredFeedRecovery || 0),
    walletTransferPosted: round2(transfer.amount),
    walletTransferAmount: round2(-transfer.amount),
    walletTransferRowCount: transfer.count,
    debtCarry: round2(s.debtCarry || 0),
    amountPaid,
    pendingReserved,
    writtenOffNet,
    outstandingLiability,
    unreservedLiability,
    overCommitted,
    liabilityOpened: settlementAmount > 0,
    confirmedPaymentRows: paymentAgg?.confirmedCount ?? null,
    confirmedPaymentRowsAmount: paymentAgg?.confirmedAmount ?? null,
    reconciliationMismatch:
      paymentAgg && paymentAgg.confirmedCount > 0
        ? Math.abs(paymentAgg.confirmedAmount - amountPaid) > 0.01
        : false,
  };
};

const fetchSettlementReport = async ({ cooperativeId, year, month }) => {
  const coopId = requireCoop(cooperativeId);
  const ym = monthMatch(year, month);
  const settlements = await Settlement.find({
    cooperativeId: coopId,
    ...(ym || {}),
  })
    .populate('farmerId', 'name farmer_code phone')
    .sort({ year: -1, month: -1, _id: 1 })
    .lean();

  const settlementIds = settlements.map((s) => s._id);
  const batchIds = [...new Set(settlements.map((s) => String(s.batchId)))]
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const [batches, transferRows, paymentRows] = await Promise.all([
    batchIds.length
      ? SettlementBatch.find({ _id: { $in: batchIds }, cooperativeId: coopId })
          .select('_id year month status closedAt settledAt')
          .lean()
      : [],
    settlementIds.length
      ? Ledger.aggregate([
          {
            $match: {
              cooperativeId: coopId,
              settlementId: { $in: settlementIds },
              type: { $in: SETTLEMENT_TYPES },
            },
          },
          {
            $group: {
              _id: '$settlementId',
              amount: { $sum: '$amount' },
              count: { $sum: 1 },
            },
          },
        ])
      : [],
    settlementIds.length
      ? Payment.aggregate([
          {
            $match: {
              cooperativeId: coopId,
              settlementId: { $in: settlementIds },
              status: 'CONFIRMED',
            },
          },
          {
            $group: {
              _id: '$settlementId',
              confirmedAmount: { $sum: '$amount' },
              confirmedCount: { $sum: 1 },
            },
          },
        ])
      : [],
  ]);

  const batchById = new Map(batches.map((b) => [String(b._id), b]));
  const transferBySettlement = new Map(
    transferRows.map((r) => [String(r._id), { amount: Number(r.amount) || 0, count: Number(r.count) || 0 }])
  );
  const paymentBySettlement = new Map(
    paymentRows.map((r) => [String(r._id), {
      confirmedAmount: round2(Number(r.confirmedAmount) || 0),
      confirmedCount: Number(r.confirmedCount) || 0,
    }])
  );

  const details = settlements.map((s) => shapeSettlement(s, {
    batchById,
    transferBySettlement,
    paymentBySettlement,
  }));

  const totals = emptyTotals();
  const exceptions = [];
  for (const d of details) {
    totals.settlementCount += 1;
    if (!d.isV2) {
      totals.unbaselinedLegacyCount += 1;
      exceptions.push({
        code: 'LEGACY_UNBASELINED',
        settlementId: d._id,
        settlementNumber: d.settlementNumber,
        message: 'Legacy settlement is not baselined to v2 accounting; amounts are not canonical and missing amountPaid is not full payment',
      });
    }
    if (d.status === 'SETTLED') totals.settledCount += 1;
    else if (d.status === 'MISMATCH') totals.mismatchCount += 1;
    else totals.generatedCount += 1;

    if (d.isV2) {
      totals.totalEntitlement = round2(totals.totalEntitlement + (d.settlementEntitlement || 0));
      totals.totalSettlementAmount = round2(totals.totalSettlementAmount + (d.settlementAmount || 0));
      totals.totalDebtCarry = round2(totals.totalDebtCarry + (d.debtCarry || 0));
      totals.totalOpeningDebtCarry = round2(totals.totalOpeningDebtCarry + (d.priorDebtCarry || 0));
      totals.totalMilkEarnings = round2(totals.totalMilkEarnings + (d.milkEarnings || 0));
      totals.totalFeedRecovery = round2(totals.totalFeedRecovery + (d.feedRecovery || 0));
      totals.totalDeferredFeedRecovery = round2(
        totals.totalDeferredFeedRecovery + (d.deferredFeedRecovery || 0)
      );
      totals.totalOtherDeductions = round2(totals.totalOtherDeductions + (d.otherDeductions || 0));
    }
    totals.totalWalletTransfer = round2(totals.totalWalletTransfer + (d.walletTransferPosted || 0));
    if (d.isLocked) {
      totals.v2LockedCount += 1;
      totals.totalConfirmedPaid = round2(totals.totalConfirmedPaid + d.amountPaid);
      totals.totalPendingReserved = round2(totals.totalPendingReserved + d.pendingReserved);
      totals.totalWrittenOffNet = round2(totals.totalWrittenOffNet + d.writtenOffNet);
      totals.totalOutstandingLiability = round2(totals.totalOutstandingLiability + d.outstandingLiability);
      totals.totalUnreservedLiability = round2(totals.totalUnreservedLiability + d.unreservedLiability);
      if (d.overCommitted) {
        exceptions.push({
          code: 'PAYMENT_OVER_COMMITTED',
          settlementId: d._id,
          settlementNumber: d.settlementNumber,
          message: 'amountPaid + pendingReserved + writtenOffNet exceeds settlementAmount',
        });
      }
      const expectedTransfer = round2(-(d.settlementAmount + (d.deferredFeedRecovery || 0)));
      if (Math.abs(d.walletTransferPosted - expectedTransfer) > 0.01 && Math.abs(expectedTransfer) > 0.01) {
        exceptions.push({
          code: 'SETTLEMENT_TRANSFER_MISMATCH',
          settlementId: d._id,
          settlementNumber: d.settlementNumber,
          expectedTransfer,
          walletRecoveryIncluded: d.deferredFeedRecovery || 0,
          actualTransfer: d.walletTransferPosted,
          message: 'Recorded SETTLEMENT wallet transfer does not equal -(settlementAmount + deferredFeedRecovery)',
        });
      }
      if (d.reconciliationMismatch) {
        exceptions.push({
          code: 'CONFIRMED_PAYMENT_MISMATCH',
          settlementId: d._id,
          settlementNumber: d.settlementNumber,
          settlementAmountPaid: d.amountPaid,
          confirmedPaymentRowsAmount: d.confirmedPaymentRowsAmount,
          message: 'Settlement amountPaid differs from sum of CONFIRMED Payment rows',
        });
      }
    }
  }

  return {
    labels: {
      calendarMilkMonth: ym ? `${ym.year}-${String(ym.month).padStart(2, '0')}` : 'all',
      settlementAmount: 'Locked settlement entitlement amount S',
      walletTransfer: 'Wallet-to-liability SETTLEMENT transfer plus deferred feed debt recovery; not cash payment',
      confirmedCashPaid: 'Confirmed cash/bank payments net of full reversals',
      pendingInstruction: 'Pending payment reservation inside unpaid liability',
      outstandingLiability: 'Cooperative payable liability L = S - confirmedPaid - writtenOffNet',
      debtCarry: 'Negative entitlement carried into the next settlement',
    },
    summary: totals,
    exceptions,
    details,
  };
};

const fetchPaymentsReport = async ({
  cooperativeId,
  year,
  month,
  status,
  settlementId,
  farmerId,
  page = 1,
  limit = 200,
}) => {
  const coopId = requireCoop(cooperativeId);
  const filter = { cooperativeId: coopId };
  if (status) filter.status = String(status).toUpperCase();
  if (settlementId) filter.settlementId = toId(settlementId);
  if (farmerId) filter.farmerId = toId(farmerId);

  const ym = monthMatch(year, month);
  let periodScope = null;
  if (ym) {
    const { periodStart, nextPeriodStart } = getPeriodBounds(ym.year, ym.month);
    periodScope = { periodStart, nextPeriodStart };
    filter.$or = [
      { status: 'PENDING', createdAt: { $lt: nextPeriodStart } },
      { status: 'CONFIRMED', confirmedAt: { $gte: periodStart, $lt: nextPeriodStart } },
      { status: 'REVERSED', reversedAt: { $gte: periodStart, $lt: nextPeriodStart } },
      { status: 'CANCELLED', cancelledAt: { $gte: periodStart, $lt: nextPeriodStart } },
      { status: 'FAILED', failedAt: { $gte: periodStart, $lt: nextPeriodStart } },
    ];
  }

  const pageNumber = Math.max(1, parseInt(page, 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));

  const [payments, total, statusAgg] = await Promise.all([
    Payment.find(filter)
      .populate('farmerId', 'name farmer_code')
      .populate('settlementId', 'settlementNumber year month settlementAmount accountingVersion status batchId')
      .sort({ createdAt: -1 })
      .skip((pageNumber - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    Payment.countDocuments(filter),
    Payment.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          amount: { $sum: '$amount' },
        },
      },
    ]),
  ]);

  const byStatus = {};
  for (const s of ['PENDING', 'CONFIRMED', 'FAILED', 'CANCELLED', 'REVERSED']) {
    byStatus[s] = { count: 0, amount: 0 };
  }
  for (const row of statusAgg) {
    byStatus[row._id] = { count: row.count, amount: round2(row.amount || 0) };
  }

  const confirmedCashTotal = round2(byStatus.CONFIRMED.amount);
  const reversedThisPeriod = round2(byStatus.REVERSED.amount);
  const pendingTotal = round2(byStatus.PENDING.amount);

  return {
    labels: {
      confirmedCashPaid: 'Payments currently CONFIRMED; net of full reversals',
      pendingInstruction: 'PENDING reservations; not cash and do not reduce liability',
      reversedPayments: 'CONFIRMED payments fully reversed in this scope',
      cashPeriodBasis: ym
        ? 'Calendar month of confirmedAt/reversedAt/terminal command; pending shown if created before period end'
        : 'All-time payment ledger',
    },
    summary: {
      total: total,
      byStatus,
      confirmedCashTotal,
      reversedPaymentsTotal: reversedThisPeriod,
      netConfirmedCash: round2(confirmedCashTotal - reversedThisPeriod),
      pendingTotal,
      failedTotal: round2(byStatus.FAILED.amount),
      cancelledTotal: round2(byStatus.CANCELLED.amount),
    },
    period: ym ? { year: ym.year, month: ym.month, ...periodScope } : null,
    payments: payments.map((p) => ({
      ...p,
      farmerName: p.farmerId?.name || '',
      farmerCode: p.farmerId?.farmer_code || '',
      settlementNumber: p.settlementId?.settlementNumber || null,
    })),
    total,
    page: pageNumber,
    limit: pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
};

const fetchLiabilitiesReport = async ({ cooperativeId, year, month }) => {
  const coopId = requireCoop(cooperativeId);
  const ym = monthMatch(year, month);
  const filter = {
    cooperativeId: coopId,
    status: 'SETTLED',
    accountingVersion: 2,
    ...(ym || {}),
  };
  const settlements = await Settlement.find(filter)
    .populate('farmerId', 'name farmer_code phone')
    .sort({ year: -1, month: -1, _id: 1 })
    .lean();

  const batchIds = [...new Set(settlements.map((s) => String(s.batchId)))]
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const [batches, adjustments] = await Promise.all([
    batchIds.length
      ? SettlementBatch.find({ _id: { $in: batchIds }, cooperativeId: coopId })
          .select('_id year month status closedAt')
          .lean()
      : [],
    settlements.length
      ? LiabilityAdjustment.aggregate([
          {
            $match: {
              cooperativeId: coopId,
              settlementId: { $in: settlements.map((s) => s._id) },
              status: 'APPROVED',
            },
          },
          { $group: { _id: { settlementId: '$settlementId', kind: '$kind' }, total: { $sum: '$amount' } } },
        ])
      : [],
  ]);
  const batchById = new Map(batches.map((b) => [String(b._id), b]));
  const adjustmentBySettlement = new Map();
  for (const a of adjustments) {
    const id = String(a._id.settlementId);
    const entry = adjustmentBySettlement.get(id) || { writeOffs: 0, reinstatements: 0 };
    if (a._id.kind === 'WRITE_OFF') entry.writeOffs = round2(a.total);
    else entry.reinstatements = round2(a.total);
    adjustmentBySettlement.set(id, entry);
  }

  const rows = settlements.map((s) => {
    const shaped = shapeSettlement(s, { batchById });
    const adj = adjustmentBySettlement.get(String(s._id)) || { writeOffs: 0, reinstatements: 0 };
    return {
      ...shaped,
      approvedWriteOffs: adj.writeOffs,
      approvedReinstatements: adj.reinstatements,
      batchStatus: batchById.get(String(s.batchId))?.status || shaped.batchStatus,
      closed: batchById.get(String(s.batchId))?.status === 'CLOSED',
    };
  });
  const outstanding = rows.filter((r) => r.outstandingLiability > 0 || r.pendingReserved > 0);

  const summary = {
    settlementCount: rows.length,
    liabilityCount: outstanding.length,
    closedWithLiabilityCount: outstanding.filter((r) => r.closed).length,
    totalSettlementAmount: round2(rows.reduce((s, r) => s + r.settlementAmount, 0)),
    totalConfirmedPaid: round2(rows.reduce((s, r) => s + r.amountPaid, 0)),
    totalPendingReserved: round2(rows.reduce((s, r) => s + r.pendingReserved, 0)),
    totalWrittenOffNet: round2(rows.reduce((s, r) => s + r.writtenOffNet, 0)),
    totalOutstandingLiability: round2(rows.reduce((s, r) => s + r.outstandingLiability, 0)),
    totalUnreservedLiability: round2(rows.reduce((s, r) => s + r.unreservedLiability, 0)),
  };

  return {
    labels: {
      outstandingLiability: 'Cooperative payable liability by original settlement; survives batch close',
      pendingInstruction: 'Active pending payment reservation inside liability',
      unreservedLiability: 'outstandingLiability - pendingReserved (available for new payment/write-off)',
    },
    summary,
    liabilities: outstanding,
    allSettlements: rows,
  };
};

const fetchFeedRecoveryReport = async ({
  cooperativeId,
  year,
  month,
  allocationYear,
  allocationMonth,
  feedPeriodYear,
  feedPeriodMonth,
  farmerId,
}) => {
  const coopId = requireCoop(cooperativeId);
  const ym = monthMatch(allocationYear ?? year, allocationMonth ?? month);
  const feedYm = monthMatch(feedPeriodYear, feedPeriodMonth);
  const feedBounds = feedYm ? getPeriodBounds(feedYm.year, feedYm.month) : null;
  const feedStartYmd = feedBounds ? getKenyaDateString(feedBounds.periodStart) : null;
  const feedEndYmd = feedBounds ? getKenyaDateString(feedBounds.nextPeriodStart) : null;
  const allocationFilter = {
    cooperativeId: coopId,
    ...(ym || {}),
    ...(farmerId ? { farmerId: toId(farmerId) } : {}),
  };
  const feedTransactionFilter = {
    cooperativeId: coopId,
    type: 'feed',
    status: 'completed',
    ...(feedBounds
      ? {
          $or: [
            { 'feedPeriod.periodEnd': { $gte: feedStartYmd, $lt: feedEndYmd } },
            { 'feedPeriod.periodKey': { $gte: feedStartYmd, $lt: feedEndYmd } },
          ],
        }
      : {}),
  };
  const [allocations, breakdownRows, feedTransactions, feedReturns] = await Promise.all([
    FeedRecoveryAllocation.find(allocationFilter)
      .populate('farmerId', 'name farmer_code')
      .populate('transactionId', 'receipt_num productName quantity cost paymentMethod feedPeriod')
      .sort({ year: -1, month: -1, createdAt: -1 })
      .limit(1000)
      .lean(),
    FeedRecoveryAllocation.aggregate([
      { $match: allocationFilter },
      {
        $group: {
          _id: { year: '$year', month: '$month', kind: '$kind', status: '$status' },
          amount: { $sum: '$amount' },
          delta: { $sum: '$delta' },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.kind': 1, '_id.status': 1 } },
    ]),
    Transaction.find(feedTransactionFilter)
      .select('receipt_num productName quantity cost paymentMethod feedPeriod farmer_id collectionDate timestamp_server createdAt')
      .lean(),
    FeedReturn.find({
      cooperativeId: coopId,
      ...(farmerId ? { farmerId: toId(farmerId) } : {}),
      ...(feedBounds
        ? {
            $or: [
              { 'originalFeedPeriod.periodEnd': { $gte: feedStartYmd, $lt: feedEndYmd } },
              { 'originalFeedPeriod.periodKey': { $gte: feedStartYmd, $lt: feedEndYmd } },
            ],
          }
        : {}),
    })
      .select('quantity amount cashRefundAmount walletCreditAmount refundMethod originalFeedPeriodKey originalFeedPeriod originalPaymentMethod')
      .lean(),
  ]);

  const feedPeriodRows = new Map();
  for (const tx of feedTransactions) {
    const periodKey = tx.feedPeriod?.periodKey || 'UNPROVABLE_LEGACY_PERIOD';
    const key = `${periodKey}|${tx.paymentMethod || 'balance'}`;
    const row = feedPeriodRows.get(key) || {
      periodKey,
      periodStart: tx.feedPeriod?.periodStart || null,
      periodEnd: tx.feedPeriod?.periodEnd || null,
      paymentMethod: tx.paymentMethod || 'balance',
      quantity: 0,
      salesAmount: 0,
      cashSalesAmount: 0,
      balanceSalesAmount: 0,
      returnedQuantity: 0,
      returnAmount: 0,
      cashRefunds: 0,
      walletReturnCredits: 0,
      transactionCount: 0,
      unprovablePeriodCount: 0,
    };
    row.quantity = round2(row.quantity + (Number(tx.quantity) || 0));
    row.salesAmount = round2(row.salesAmount + (Number(tx.cost) || 0));
    if (tx.paymentMethod === 'cash') row.cashSalesAmount = round2(row.cashSalesAmount + (Number(tx.cost) || 0));
    else row.balanceSalesAmount = round2(row.balanceSalesAmount + (Number(tx.cost) || 0));
    row.transactionCount += 1;
    if (!tx.feedPeriod?.periodKey) row.unprovablePeriodCount += 1;
    feedPeriodRows.set(key, row);
  }
  for (const ret of feedReturns) {
    const periodKey = ret.originalFeedPeriod?.periodKey || ret.originalFeedPeriodKey || 'UNPROVABLE_LEGACY_PERIOD';
    const key = `${periodKey}|${ret.originalPaymentMethod || 'balance'}`;
    const row = feedPeriodRows.get(key) || {
      periodKey,
      periodStart: ret.originalFeedPeriod?.periodStart || null,
      periodEnd: ret.originalFeedPeriod?.periodEnd || null,
      paymentMethod: ret.originalPaymentMethod || 'balance',
      quantity: 0,
      salesAmount: 0,
      cashSalesAmount: 0,
      balanceSalesAmount: 0,
      returnedQuantity: 0,
      returnAmount: 0,
      cashRefunds: 0,
      walletReturnCredits: 0,
      transactionCount: 0,
      unprovablePeriodCount: 0,
    };
    row.returnedQuantity = round2(row.returnedQuantity + (Number(ret.quantity) || 0));
    row.returnAmount = round2(row.returnAmount + (Number(ret.amount) || 0));
    row.cashRefunds = round2(row.cashRefunds + (Number(ret.cashRefundAmount) || 0));
    row.walletReturnCredits = round2(row.walletReturnCredits + (Number(ret.walletCreditAmount) || 0));
    feedPeriodRows.set(key, row);
  }

  const feedPeriods = [...feedPeriodRows.values()].map((r) => ({
    ...r,
    netQuantity: round2(r.quantity - r.returnedQuantity),
    netFeedRevenue: round2(r.salesAmount - r.cashRefunds),
    netCashFeedRevenue: round2(r.cashSalesAmount - r.cashRefunds),
    note: 'Revenue follows feed-period sale attribution; cash refunds reduce net feed revenue; wallet return credits are disclosed separately',
  }));

  const breakdown = breakdownRows.map((r) => ({
    year: r._id.year,
    month: r._id.month,
    kind: r._id.kind,
    status: r._id.status,
    amount: round2(r.amount || 0),
    delta: round2(r.delta || 0),
    count: r.count,
  }));
  const totals = {
    plannedDelta: round2(breakdown.filter((b) => b.status === 'PLANNED').reduce((s, b) => s + b.delta, 0)),
    appliedDelta: round2(breakdown.filter((b) => b.status === 'APPLIED').reduce((s, b) => s + b.delta, 0)),
    plannedRecovery: 0,
    plannedCredits: 0,
    appliedRecovery: 0,
    appliedCredits: 0,
    count: breakdown.reduce((s, b) => s + b.count, 0),
  };
  for (const b of breakdown) {
    if (b.kind === 'REVERSAL_CREDIT') {
      if (b.status === 'PLANNED') totals.plannedCredits += b.amount;
      else totals.appliedCredits += b.amount;
    } else if (b.status === 'PLANNED') totals.plannedRecovery += b.amount;
    else totals.appliedRecovery += b.amount;
  }
  totals.plannedRecovery = round2(totals.plannedRecovery);
  totals.plannedCredits = round2(totals.plannedCredits);
  totals.appliedRecovery = round2(totals.appliedRecovery);
  totals.appliedCredits = round2(totals.appliedCredits);

  return {
    basis: {
      allocationYear: ym?.year ?? null,
      allocationMonth: ym?.month ?? null,
      feedPeriodYear: feedYm?.year ?? null,
      feedPeriodMonth: feedYm?.month ?? null,
    },
    labels: {
      feedPeriod: 'Frozen Nairobi feed period from original sale/business date',
      recoveryAllocation: 'Non-wallet subledger effect on settlement entitlement only',
      netFeedRevenue: 'Completed feed sales minus posted cash refunds for the feed period',
    },
    summary: {
      ...totals,
      feedPeriodRevenue: round2(feedPeriods.reduce((s, r) => s + r.salesAmount, 0)),
      feedPeriodCashRefunds: round2(feedPeriods.reduce((s, r) => s + r.cashRefunds, 0)),
      netFeedRevenue: round2(feedPeriods.reduce((s, r) => s + r.netFeedRevenue, 0)),
      feedPeriodQuantity: round2(feedPeriods.reduce((s, r) => s + r.quantity, 0)),
      returnedQuantity: round2(feedPeriods.reduce((s, r) => s + r.returnedQuantity, 0)),
      returnAmount: round2(feedPeriods.reduce((s, r) => s + r.returnAmount, 0)),
    },
    breakdown,
    allocations: allocations.map((a) => ({
      ...a,
      farmerName: a.farmerId?.name || '',
      farmerCode: a.farmerId?.farmer_code || '',
      receiptNumber: a.transactionId?.receipt_num || null,
    })),
    feedPeriods,
  };
};

const fetchLiveWalletSummary = async ({ cooperativeId }) => {
  const coopId = requireCoop(cooperativeId);
  const [balances, plannedAlloc, latestDebt] = await Promise.all([
    Ledger.aggregate([
      { $match: { cooperativeId: coopId, type: { $in: WALLET_TYPES } } },
      { $sort: { postingSeq: -1, timestamp: -1, _id: -1 } },
      { $group: { _id: '$farmerId', runningBalance: { $first: '$runningBalance' } } },
    ]),
    FeedRecoveryAllocation.aggregate([
      { $match: { cooperativeId: coopId, status: 'PLANNED' } },
      { $group: { _id: null, netDelta: { $sum: '$delta' } } },
    ]),
    Settlement.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          accountingVersion: 2,
          status: 'SETTLED',
        },
      },
      { $sort: { year: -1, month: -1 } },
      { $group: { _id: '$farmerId', debtCarry: { $first: '$debtCarry' } } },
      { $group: { _id: null, totalDebtCarry: { $sum: '$debtCarry' } } },
    ]),
  ]);
  let positiveTotal = 0;
  let negativeTotal = 0;
  let positiveCount = 0;
  let negativeCount = 0;
  let zeroCount = 0;
  for (const b of balances) {
    const v = Number(b.runningBalance) || 0;
    if (v > 0) { positiveTotal += v; positiveCount += 1; }
    else if (v < 0) { negativeTotal += Math.abs(v); negativeCount += 1; }
    else zeroCount += 1;
  }
  return {
    labels: {
      liveWallet: 'Farmer wallet position from wallet-affecting journal rows only; not settlement payable',
    },
    summary: {
      liveWalletPositiveTotal: round2(positiveTotal),
      liveWalletNegativeTotal: round2(negativeTotal),
      outstandingWalletDeficit: round2(negativeTotal),
      positiveCount,
      negativeCount,
      zeroCount,
      plannedAllocationNet: round2(plannedAlloc[0]?.netDelta || 0),
      latestDebtCarryTotal: round2(latestDebt[0]?.totalDebtCarry || 0),
      note: 'Wallet deficit, unapplied allocation and debt carry are evidence/components, never added on top of wallet deficit',
    },
  };
};

const getBankPaymentInstructions = async ({ cooperativeId, year, month }) => {
  const report = await fetchSettlementReport({ cooperativeId, year, month });
  const locked = report.details.filter((d) => d.isLocked);
  const rows = locked
    .filter((d) => d.unreservedLiability > 0 || d.outstandingLiability > 0)
    .map((d) => ({
      settlementId: d._id,
      settlementNumber: d.settlementNumber,
      farmerId: d.farmerId?._id || d.farmerId,
      farmerCode: d.farmerCode,
      farmerName: d.farmerName,
      settlementAmount: d.settlementAmount,
      confirmedPaid: d.amountPaid,
      pendingReserved: d.pendingReserved,
      writtenOffNet: d.writtenOffNet,
      outstandingLiability: d.outstandingLiability,
      // Bank instruction pays the remaining liability; settlement basis is locked S.
      netPayout: d.outstandingLiability,
    }));
  return { report, rows, excludedLegacyCount: report.summary.unbaselinedLegacyCount };
};

module.exports = {
  fetchSettlementReport,
  fetchPaymentsReport,
  fetchLiabilitiesReport,
  fetchFeedRecoveryReport,
  fetchLiveWalletSummary,
  getBankPaymentInstructions,
  shapeSettlement,
};
