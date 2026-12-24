const { getKenyaDateString, parseKenyaDate } = require('./dateUtils');

const DEFAULT_FEED_CLOSING_DAY = 22;

const normalizeClosingDay = (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 28) return DEFAULT_FEED_CLOSING_DAY;
  return n;
};

const toDateParts = (dateInput = new Date()) => {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const ymd = getKenyaDateString(Number.isNaN(date.getTime()) ? new Date() : date);
  const [year, month, day] = ymd.split('-').map(Number);
  return { year, month, day, ymd };
};

const formatYmd = (year, month, day) => {
  const d = new Date(Date.UTC(year, month - 1, day));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

const addDays = (ymd, days) => {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
};

const addMonths = (year, month, delta) => {
  const index = year * 12 + (month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
};

/**
 * Resolve the inclusive feed accounting period containing the given business
 * date. Periods close on `closingDay` in Africa/Nairobi. The stored period
 * key is the closing date (YYYY-MM-DD), so changing the cooperative setting
 * later never reclassifies historical transactions that snapshot their period.
 */
const getFeedPeriodForDate = (dateInput = new Date(), closingDayInput = DEFAULT_FEED_CLOSING_DAY) => {
  const closingDay = normalizeClosingDay(closingDayInput);
  const { year, month, day, ymd } = toDateParts(dateInput);

  let periodEnd;
  let startMonth;
  let startYear;
  if (day <= closingDay) {
    periodEnd = formatYmd(year, month, closingDay);
    const prev = addMonths(year, month, -1);
    startMonth = prev.month;
    startYear = prev.year;
  } else {
    const next = addMonths(year, month, 1);
    periodEnd = formatYmd(next.year, next.month, closingDay);
    startMonth = month;
    startYear = year;
  }
  const previousClosing = formatYmd(startYear, startMonth, closingDay);
  const periodStart = addDays(previousClosing, 1);
  const periodEndExclusive = addDays(periodEnd, 1);
  return {
    closingDay,
    businessDate: ymd,
    periodKey: periodEnd,
    periodStart,
    periodEnd,
    periodEndExclusive,
    periodStartAt: parseKenyaDate(periodStart),
    periodEndAt: parseKenyaDate(periodEnd),
    periodEndExclusiveAt: parseKenyaDate(periodEndExclusive),
  };
};

module.exports = {
  DEFAULT_FEED_CLOSING_DAY,
  normalizeClosingDay,
  getFeedPeriodForDate,
};
