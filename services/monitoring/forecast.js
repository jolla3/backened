// services/monitoring/forecast.js
const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const RateVersion = require('../../models/rateVersion');
const { getDateRange } = require('./helpers');
const { getKenyaDateString } = require('../../utils/dateUtils');

const getForecast = async (cooperativeId) => {
  const now = new Date();
  const todayRange = getDateRange('today');
  const today = todayRange.start;
  const last30Days = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);

  // Get daily totals for last 30 days
  const dailyTotals = await Transaction.aggregate([
    {
      $match: {
        cooperativeId: new mongoose.Types.ObjectId(cooperativeId),
        type: 'milk',
        status: 'completed',
        timestamp_server: { $gte: last30Days, $lt: today },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$timestamp_server', timezone: 'Africa/Nairobi' } },
        litres: { $sum: '$litres' },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Zero-fill calendar days so a missing delivery day is a real zero rather
  // than inflating the average by being omitted.
  const byDay = new Map(dailyTotals.map((d) => [d._id, d.litres]));
  const values = [];
  const calendar = [];
  for (let i = 29; i >= 0; i -= 1) {
    const day = new Date(today.getTime() - i * 24 * 60 * 60 * 1000);
    const key = getKenyaDateString(day);
    const litres = byDay.get(key) || 0;
    values.push(litres);
    calendar.push({ date: key, litres });
  }
  const observedDays = dailyTotals.length;

  if (observedDays < 7) {
    return {
      tomorrowMilk: null,
      nextWeekMilk: null,
      confidence: 'low',
      reason: 'Insufficient data (need at least 7 days with deliveries)',
      observedDays,
      historical: calendar.slice(-7),
    };
  }

  const avgLast7 = values.slice(-7).reduce((s, v) => s + v, 0) / 7;
  const avgLast30 = values.reduce((s, v) => s + v, 0) / values.length;

  const tomorrowPrediction = avgLast7 * 0.7 + avgLast30 * 0.3;
  const nextWeekPrediction = tomorrowPrediction * 7;

  const variance = values.reduce((s, v) => s + Math.pow(v - avgLast30, 2), 0) / values.length;
  const stddev = Math.sqrt(variance);
  const cv = avgLast30 > 0 ? (stddev / avgLast30) * 100 : 100;

  let confidence = 'medium';
  if (cv < 20) confidence = 'high';
  else if (cv > 50) confidence = 'low';

  // Get latest milk rate
  const rateDoc = await RateVersion.findOne({
    cooperativeId,
    type: 'milk',
    effective_date: { $lte: now },
  }).sort({ effective_date: -1 }).lean();
  const rate = rateDoc?.rate || 0;

  const expectedPayout = Math.round(tomorrowPrediction * rate);
  const expectedFeedDemand = Math.round(tomorrowPrediction / 100);

  // Weekend effect
  const todayDay = now.getDay();
  const isWeekend = todayDay === 0 || todayDay === 6;

  return {
    tomorrowMilk: Math.round(tomorrowPrediction),
    nextWeekMilk: Math.round(nextWeekPrediction),
    expectedPayout,
    expectedFeedDemand,
    confidence,
    isWeekend,
    basedOnDays: values.length,
    observedDays,
    forecastType: 'estimate',
    trend: tomorrowPrediction > avgLast30 ? 'up' : 'down',
    historical: calendar.slice(-7),
  };
};

module.exports = { getForecast };