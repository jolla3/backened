// services/reports/comparisonService.js
//
// Lightweight month-over-month read. It deliberately reuses the same status,
// business-date and ledger rules as the monthly report but avoids rebuilding
// charts, forecasts and audit sections.

const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const Ledger = require('../../models/ledger');
const Settlement = require('../../models/settlement');
const { getPeriodBounds } = require('../settlementMath');
const { OPEN_STATUSES, SETTLED_STATUSES } = require('./settlementService');

const pctChange = (current, previous) => {
  const curr = Number(current) || 0;
  const prev = Number(previous) || 0;
  if (!prev) return null;
  return Number((((curr - prev) / prev) * 100).toFixed(1));
};

const payableOf = (settlement) =>
  Number(
    settlement.amountPayable ??
      settlement.payableToFarmer ??
      settlement.totalPayable ??
      0
  ) || 0;

const periodMetrics = async (year, month, cooperativeId) => {
  const { periodStart, nextPeriodStart, periodEnd } = getPeriodBounds(year, month);
  const coopId = new mongoose.Types.ObjectId(cooperativeId);
  const startDateStr = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const endDateStr = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  const [milk, feed, payouts, feedLedger, settlements] = await Promise.all([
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
    // Feed revenue is read from the ledger, matching the monthly report's
    // cooperativeRevenue block. Transaction cost is not used because a single
    // FEED_DEBIT row can settle several receipts, which would understate revenue.
    Ledger.aggregate([
      {
        $match: {
          cooperativeId: coopId,
          type: { $in: ['FEED_DEBIT', 'FEED_CASH_SALE'] },
          timestamp: { $gte: periodStart, $lte: periodEnd },
        },
      },
      {
        $group: {
          _id: '$type',
          amount: { $sum: { $abs: '$amount' } },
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
      .select('status amountPayable payableToFarmer totalPayable amountPaid')
      .lean(),
  ]);

  let paid = 0;
  let pending = 0;
  for (const settlement of settlements) {
    if (SETTLED_STATUSES.includes(settlement.status)) {
      paid += settlement.amountPaid != null ? Number(settlement.amountPaid) : payableOf(settlement);
    } else if (OPEN_STATUSES.includes(settlement.status)) {
      pending += payableOf(settlement);
    }
  }

  const feedRevenue = feedLedger.reduce((total, row) => total + (Number(row.amount) || 0), 0);

  return {
    milkLitres: milk[0]?.litres || 0,
    milkTransactions: milk[0]?.transactions || 0,
    activeFarmers: milk[0]?.farmerIds?.length || 0,
    milkPayout: payouts[0]?.total || 0,
    farmersPaid: payouts[0]?.farmers?.length || 0,
    feedRevenue,
    feedQuantity: feed[0]?.quantity || 0,
    settlementsPaid: paid,
    settlementsPending: pending,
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
    current,
    previous,
    changes: {
      milkLitres: pctChange(current.milkLitres, previous.milkLitres),
      milkPayout: pctChange(current.milkPayout, previous.milkPayout),
      milkTransactions: pctChange(current.milkTransactions, previous.milkTransactions),
      activeFarmers: pctChange(current.activeFarmers, previous.activeFarmers),
      feedRevenue: pctChange(current.feedRevenue, previous.feedRevenue),
      feedQuantity: pctChange(current.feedQuantity, previous.feedQuantity),
      settlementsPaid: pctChange(current.settlementsPaid, previous.settlementsPaid),
    },
  };
};

module.exports = { getPeriodComparison, periodMetrics };
