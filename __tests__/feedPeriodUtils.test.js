const {
  DEFAULT_FEED_CLOSING_DAY,
  normalizeClosingDay,
  getFeedPeriodForDate,
} = require('../utils/feedPeriodUtils');

describe('Feed accounting periods (Africa/Nairobi)', () => {
  it('defaults to closing day 22 and returns the inclusive monthly period', () => {
    const period = getFeedPeriodForDate(new Date('2026-12-17T08:00:00.000Z'));

    expect(DEFAULT_FEED_CLOSING_DAY).toBe(22);
    expect(period).toMatchObject({
      closingDay: 22,
      businessDate: '2026-12-17',
      periodKey: '2026-12-22',
      periodStart: '2026-11-23',
      periodEnd: '2026-12-22',
      periodEndExclusive: '2026-12-23',
    });
    expect(period.periodStartAt.toISOString()).toBe('2026-11-22T21:00:00.000Z');
    expect(period.periodEndAt.toISOString()).toBe('2026-12-21T21:00:00.000Z');
  });

  it('includes the closing day in the closing period and starts the next period the next day', () => {
    const closing = getFeedPeriodForDate(new Date('2026-12-22T20:59:59.000Z'), 22);
    const next = getFeedPeriodForDate(new Date('2026-12-22T21:00:00.000Z'), 22);

    expect(closing.businessDate).toBe('2026-12-22');
    expect(closing.periodKey).toBe('2026-12-22');
    expect(closing.periodStart).toBe('2026-11-23');

    expect(next.businessDate).toBe('2026-12-23');
    expect(next.periodKey).toBe('2027-01-22');
    expect(next.periodStart).toBe('2026-12-23');
    expect(next.periodEnd).toBe('2027-01-22');
    expect(next.periodEndExclusive).toBe('2027-01-23');
  });

  it('uses the cooperative configured closing day without breaking short months', () => {
    const earlyClose = getFeedPeriodForDate(new Date('2026-12-06T10:00:00.000Z'), 5);
    expect(earlyClose).toMatchObject({
      closingDay: 5,
      businessDate: '2026-12-06',
      periodKey: '2027-01-05',
      periodStart: '2026-12-06',
      periodEnd: '2027-01-05',
      periodEndExclusive: '2027-01-06',
    });

    const febClose = getFeedPeriodForDate(new Date('2026-03-01T10:00:00.000Z'), 28);
    expect(febClose).toMatchObject({
      closingDay: 28,
      businessDate: '2026-03-01',
      periodKey: '2026-03-28',
      periodStart: '2026-03-01',
      periodEnd: '2026-03-28',
      periodEndExclusive: '2026-03-29',
    });
  });

  it('falls back to 22 for invalid closing-day configuration', () => {
    for (const invalid of [0, 29, 1.5, 'abc', null, undefined]) {
      expect(normalizeClosingDay(invalid)).toBe(22);
    }
    expect(normalizeClosingDay('25')).toBe(25);
    expect(normalizeClosingDay(1)).toBe(1);
    expect(normalizeClosingDay(28)).toBe(28);
  });
});
