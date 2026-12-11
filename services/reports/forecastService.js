const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');

const { getPeriodBounds } = require('../settlementMath');

const monthKey = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const yearPart = parts.find((p) => p.type === 'year').value;
  const monthPart = parts.find((p) => p.type === 'month').value;
  return `${yearPart}-${monthPart}`;
};

const shiftMonth = (key, delta) => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

const buildForecast = async (year, month, cooperativeId) => {
  const { periodStart: startDate } = getPeriodBounds(year, month);
  const sixMonthsAgo = new Date(startDate);
  sixMonthsAgo.setUTCMonth(sixMonthsAgo.getUTCMonth() - 6);

  const historical = await Transaction.aggregate([
    {
      $match: {
        cooperativeId: new mongoose.Types.ObjectId(cooperativeId),
        type: 'milk',
        status: 'completed',
        timestamp_server: { $gte: sixMonthsAgo, $lt: startDate },
      },
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m',
            date: '$timestamp_server',
            timezone: 'Africa/Nairobi',
          },
        },
        totalLitres: { $sum: '$litres' },
        totalPayout: { $sum: '$payout' },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  const byMonth = new Map(historical.map((h) => [h._id, h]));
  const targetMonth = monthKey(new Date(startDate));

  // Six fully populated calendar months (missing months count as zero) so a
  // single weak month does not dominate the estimate.
  const window = [6, 5, 4, 3, 2, 1].map((offset) => {
    const key = shiftMonth(targetMonth, -offset);
    const row = byMonth.get(key);
    return {
      month: key,
      totalLitres: row?.totalLitres || 0,
      totalPayout: row?.totalPayout || 0,
    };
  });

  const observed = window.filter(
    (w) => byMonth.has(w.month) && (w.totalLitres > 0 || w.totalPayout > 0)
  ).length;

  if (observed < 3) {
    return {
      available: false,
      forecastType: 'estimate',
      reason: `Need at least 3 months of completed history. Found ${observed} month(s) with data.`,
      basedOnMonths: observed,
      window,
    };
  }

  const avgLitres = window.reduce((s, h) => s + h.totalLitres, 0) / window.length;
  const avgPayout = window.reduce((s, h) => s + h.totalPayout, 0) / window.length;
  const variance =
    window.reduce((s, h) => s + Math.pow(h.totalLitres - avgLitres, 2), 0) / window.length;
  const cv = avgLitres > 0 ? Math.sqrt(variance) / avgLitres : 1;
  const confidence = Math.max(0, Math.min(100, Math.round((1 - Math.min(cv, 1)) * 100)));

  return {
    available: true,
    forecastType: 'estimate',
    nextMonthMilk: Math.round(avgLitres),
    nextMonthPayout: Math.round(avgPayout),
    confidence,
    basedOnMonths: window.length,
    window,
  };
};

module.exports = { buildForecast };