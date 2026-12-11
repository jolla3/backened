// services/monitoring/helpers.js
const mongoose = require('mongoose');
const { getKenyaDateString, parseKenyaDate } = require('../../utils/dateUtils');

const KENYA_TZ = 'Africa/Nairobi';
const DAY_MS = 24 * 60 * 60 * 1000;

const dayStart = (value) => {
  if (value instanceof Date) return parseKenyaDate(getKenyaDateString(value));
  const raw = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return parseKenyaDate(raw.slice(0, 10));
  return parseKenyaDate(getKenyaDateString(new Date(raw)));
};

const nextDayStart = (value) => new Date(dayStart(value).getTime() + DAY_MS);

const inclusiveEnd = (nextStart) => new Date(nextStart.getTime() - 1);

/**
 * Get an inclusive [start, end] display range using Africa/Nairobi business
 * days. Queries remain equivalent to the half-open [start, nextStart).
 */
const getDateRange = (period = 'today', date = null, startDate = null, endDate = null) => {
  if (period === 'custom' && startDate && endDate) {
    return {
      start: dayStart(startDate),
      end: inclusiveEnd(nextDayStart(endDate)),
      timezone: KENYA_TZ,
    };
  }

  if (date) {
    return {
      start: dayStart(date),
      end: inclusiveEnd(nextDayStart(date)),
      timezone: KENYA_TZ,
    };
  }

  const todayStart = dayStart(new Date());

  switch (period) {
    case 'yesterday': {
      const start = new Date(todayStart.getTime() - DAY_MS);
      return { start, end: inclusiveEnd(todayStart), timezone: KENYA_TZ };
    }
    case 'week': {
      const start = new Date(todayStart.getTime() - 7 * DAY_MS);
      return { start, end: inclusiveEnd(todayStart), timezone: KENYA_TZ };
    }
    case 'month': {
      const start = new Date(todayStart.getTime() - 30 * DAY_MS);
      return { start, end: inclusiveEnd(todayStart), timezone: KENYA_TZ };
    }
    case 'today':
    default:
      return { start: todayStart, end: inclusiveEnd(nextDayStart(todayStart)), timezone: KENYA_TZ };
  }
};

/**
 * Build match stage for monitoring queries.
 */
const buildMatch = (
  cooperativeId,
  range,
  zoneFilter = null,
  session = 'all',
  additional = {}
) => {
  const match = {
    cooperativeId: new mongoose.Types.ObjectId(cooperativeId),
    type: 'milk',
    status: 'completed',
    timestamp_server: { $gte: range.start, $lte: range.end },
    ...additional,
  };
  if (zoneFilter) match.zone = zoneFilter;
  if (session === 'morning') {
    match.$expr = {
      $lt: [{ $hour: { date: '$timestamp_server', timezone: KENYA_TZ } }, 12],
    };
  } else if (session === 'afternoon') {
    match.$expr = {
      $gte: [{ $hour: { date: '$timestamp_server', timezone: KENYA_TZ } }, 12],
    };
  }
  return match;
};

module.exports = {
  KENYA_TZ,
  getDateRange,
  buildMatch,
};
