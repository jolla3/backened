// services/reports/comparisonService.js
// Month-over-month read. Explicitly labels wallet ledger activity, calendar
// milk month, feed sales, locked settlement amounts and confirmed cash alone.
const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const Ledger = require('../../models/ledger');
const Settlement = require('../../models/settlement');
const Payment = require('../../models/payment');
const FeedReturn = require('../../models/feedReturn');
const { getPeriodBounds } = require('../settlementMath');

const r2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const pctChange = (current, previous) => {
  const curr = Number(current) || 0;
  const prev = Number(previous) || 0;
  if (!prev) return null;
  return Number((((curr - prev) / prev) * 100).toFixed(1));
};

const periodMetrics = async (year, month, cooperativeId) => {
  const { periodStart, nextPeriodStart, periodEnd } = getPeriodBounds(year, month);
  const coopId = new mongoose.Types.ObjectId(cooperativeId);
  const startDateStr = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const endDateStr = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  const [milk, feed, milkLedger, feedReturns, settlements, confirmedPayments] = await Promise.all([
    Transaction.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          type: 'milk',
          status: 'completed',
          $or: [
            { collectionDate: { $gte: startDateStr, $lte: endDateStr } },
            {
              collectionDate: { $in: [null, ''] },
              timestamp_server: { $gte: periodStart, $lte: periodEnd },
            },
          ],
        },
      },
      {
        $group: {
          _id: null,
          litres: { $sum: '$litres' },
          transactions: { $sum: 1 },
          farmerIds: { $addToSet: '$farmer_id' },
          milkValue: { $sum: { $ifNull: ['$payout', 0] } },
        },
      },
    ]),
    Transaction.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          type: 'feed',
          status: 'completed',
          $or: [
            { collectionDate: { $gte: startDateStr, $lte: endDateStr } },
            {
              collectionDate: { $in: [null, ''] },
              timestamp_server: { $gte: periodStart, $lte: periodEnd },
            },
          ],
        },
      },
      {
        $group: {
          _id: null,
          quantity: { $sum: { $ifNull: ['$quantity', 0] } },
          revenue: { $sum: { $ifNull: ['$cost', 0] } },
        },
      },
    ]),
    Ledger.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          type: 'MILK_CREDIT',
          timestamp: { $gte: periodStart, $lte: periodEnd },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$amount' },
          farmers: { $addToSet: '$farmerId' },
        },
      },
    ]),
    FeedReturn.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          createdAt: { $gte: periodStart, $lt: nextPeriodStart },
        },
      },
      {
        $group: {
          _id: null,
          cashRefunds: { $sum: { $ifNull: ['$cashRefundAmount', 0] } },
          returnAmount: { $sum: { $ifNull: ['$amount', 0] } },
        },
      },
    ]),
    Settlement.find({
      cooperativeId: coopId,
      $or: [
        { year: Number(year), month: Number(month) },
        { periodStart: { $gte: periodStart, $lt: nextPeriodStart } },
      ],
    })
      .select('status accountingVersion settlementAmount amountPaid pendingReserved writtenOffNet')
      .lean(),
    Payment.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          status: 'CONFIRMED',
          confirmedAt: { $gte: periodStart, $lt: nextPeriodStart },
        },
      },
      { $group: { _id: null, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
  ]);

  const v2Settled = settlements.filter(
    (s) => Number(s.accountingVersion) === 2 && s.status === 'SETTLED'
  );
  const lockedSettlementAmount = r2(
    v2Settled.reduce((sum, s) => sum + (Number(s.settlementAmount) || 0), 0)
  );
  const outstandingLiability = r2(
    v2Settled.reduce(
      (sum, s) =>
        sum +
        ((Number(s.settlementAmount) || 0) -
          (Number(s.amountPaid) || 0) -
          (Number(s.writtenOffNet) || 0)),
      0
    )
  );
  const pendingReserved = r2(
    v2Settled.reduce((sum, s) => sum + (Number(s.pendingReserved) || 0), 0)
  );
  const feedCashRefunds = r2(feedReturns[0]?.cashRefunds || 0);
  const feedSalesRevenue = r2(feed[0]?.revenue || 0);

  return {
    milkLitres: milk[0]?.litres || 0,
    milkTransactions: milk[0]?.transactions || 0,
    activeFarmers: milk[0]?.farmerIds?.length || 0,
    milkPayout: milkLedger[0]?.total || 0,
    milkLedgerCredits: milkLedger[0]?.total || 0,
    farmersPaid: milkLedger[0]?.farmers?.length || 0,
    feedRevenue: feedSalesRevenue,
    feedSalesRevenue,
    feedCashRefunds,
    feedNetRevenue: r2(feedSalesRevenue - feedCashRefunds),
    feedReturnAmount: r2(feedReturns[0]?.returnAmount || 0),
    feedQuantity: feed[0]?.quantity || 0,
    lockedSettlementAmount,
    settlementsLockedAmount: lockedSettlementAmount,
    confirmedCashPaid: r2(confirmedPayments[0]?.amount || 0),
    confirmedPaymentCount: confirmedPayments[0]?.count || 0,
    settlementsPaid: r2(confirmedPayments[0]?.amount || 0),
    outstandingLiability,
    pendingPaymentReservations: pendingReserved,
    settlementsPending: outstandingLiability,
    legacyUnbaselinedSettlementCount: settlements.filter((s) => Number(s.accountingVersion) !== 2).length,
  };
};

const getPeriodComparison = async (year, month, cooperativeId) => {
  const prevYear = Number(month) === 1 ? Number(year) - 1 : Number(year);
  const prevMonth = Number(month) === 1 ? 12 : Number(month) - 1;
  const [current, previous] = await Promise.all([
    periodMetrics(Number(year), Number(month), cooperativeId),
    periodMetrics(prevYear, prevMonth, cooperativeId),
  ]);

  return {
    currentPeriod: { year: Number(year), month: Number(month) },
    period: { year: prevYear, month: prevMonth },
    labels: {
      feedRevenue: 'Completed feed sales in calendar month minus cash refunds',
      settlementAmount: 'Locked v2 settlement amount; not cash paid',
      confirmedCashPaid: 'CONFIRMED payments by confirmedAt in calendar month',
      outstandingLiability: 'Unpaid cooperative liability at report time for that period settlements',
    },
    current,
    previous,
    changes: {
      milkLitres: pctChange(current.milkLitres, previous.milkLitres),
      milkPayout: pctChange(current.milkPayout, previous.milkPayout),
      milkTransactions: pctChange(current.milkTransactions, previous.milkTransactions),
      activeFarmers: pctChange(current.activeFarmers, previous.activeFarmers),
      feedRevenue: pctChange(current.feedNetRevenue, previous.feedNetRevenue),
      feedQuantity: pctChange(current.feedQuantity, previous.feedQuantity),
      settlementsLockedAmount: pctChange(current.lockedSettlementAmount, previous.lockedSettlementAmount),
      confirmedCashPaid: pctChange(current.confirmedCashPaid, previous.confirmedCashPaid),
    },
  };
};

module.exports = { getPeriodComparison, periodMetrics };
