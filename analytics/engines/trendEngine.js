// analytics/engines/trendEngine.js
const computeTrends = (context) => {
  const { dailyAggregates, now } = context;

  const insufficient = (label) => ({
    currentAverage: null,
    previousAverage: null,
    growth: null,
    direction: 'unknown',
    confidence: 0,
    interpretation: 'Insufficient data for ' + label,
  });

  if (!dailyAggregates || dailyAggregates.length === 0) {
    return {
      trend7: insufficient('7-day trend'),
      trend30: insufficient('30-day trend'),
      trend90: insufficient('90-day trend'),
    };
  }

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const firstObserved = new Date(dailyAggregates[0].date);

  // Averages use the full calendar window as the denominator. Missing days
  // are zero deliveries, not excluded observations.
  const getWindow = (days, offset = 0) => {
    const end = new Date(today);
    end.setDate(end.getDate() - offset);
    const start = new Date(end);
    start.setDate(start.getDate() - days);
    const filtered = dailyAggregates.filter(d => {
      const dDate = new Date(d.date);
      return dDate >= start && dDate < end;
    });
    const hasHistory = firstObserved <= start;
    const total = filtered.reduce((s, d) => s + d.litres, 0);
    return { average: hasHistory ? total / days : 0, hasHistory };
  };

  const computeTrend = (current, previous, label) => {
    if (previous === 0 || current === 0) {
      return {
        currentAverage: Math.round(current),
        previousAverage: Math.round(previous),
        growth: null,
        direction: 'unknown',
        confidence: 0,
        interpretation: 'Insufficient data for ' + label,
      };
    }
    const change = ((current - previous) / previous) * 100;
    let direction = 'stable';
    let interpretation = `Milk deliveries are stable (${change.toFixed(1)}% change).`;
    if (change > 5) {
      direction = 'up';
      interpretation = `Milk deliveries are increasing (${change.toFixed(1)}% over ${label}).`;
    } else if (change < -5) {
      direction = 'down';
      interpretation = `Milk deliveries are declining (${Math.abs(change).toFixed(1)}% over ${label}).`;
    }
    return {
      currentAverage: Math.round(current),
      previousAverage: Math.round(previous),
      growth: parseFloat(change.toFixed(1)),
      direction,
      confidence: 91,
      interpretation,
    };
  };

  const buildTrend = (days, label) => {
    const recent = getWindow(days, 0);
    const previous = getWindow(days, days);
    if (!recent.hasHistory || !previous.hasHistory) return insufficient(label);
    return computeTrend(recent.average, previous.average, 'the previous ' + days + ' days');
  };

  return {
    trend7: buildTrend(7, '7-day trend'),
    trend30: buildTrend(30, '30-day trend'),
    trend90: buildTrend(90, '90-day trend'),
  };
};

module.exports = { computeTrends };