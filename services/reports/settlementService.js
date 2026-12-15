const mongoose = require('mongoose');
const Settlement = require('../../models/settlement');
const { getPeriodBounds } = require('../settlementMath');

const OPEN_STATUSES = ['GENERATED', 'MISMATCH', 'OVERRIDE_REQUESTED'];
const SETTLED_STATUSES = ['SETTLED'];

const fetchSettlementData = async (year, month, cooperativeId) => {
  const { periodStart, periodEnd, nextPeriodStart } = getPeriodBounds(year, month);
  const coopId = new mongoose.Types.ObjectId(cooperativeId);

  // Match settlements for this calendar period (batch year/month or periodStart)
  const settlements = await Settlement.find({
    cooperativeId: coopId,
    $or: [
      { year: Number(year), month: Number(month) },
      { periodStart: { $gte: periodStart, $lt: nextPeriodStart } },
    ],
  }).lean();

  return { settlements, period: { periodStart, periodEnd, nextPeriodStart, year, month } };
};

const buildSettlement = (data) => {
  const { settlements } = data;

  const open = settlements.filter((s) => OPEN_STATUSES.includes(s.status));
  const settled = settlements.filter((s) => SETTLED_STATUSES.includes(s.status));
  const mismatch = settlements.filter((s) => s.status === 'MISMATCH');

  const payableOf = (s) =>
    Number(
      s.amountPayable ??
        s.payableToFarmer ??
        s.totalPayable ??
        0
    ) || 0;

  const sumField = (rows, ...keys) =>
    rows.reduce((sum, s) => {
      for (const k of keys) {
        if (s[k] != null && Number.isFinite(Number(s[k]))) return sum + Number(s[k]);
      }
      return sum;
    }, 0);

  const feedDeductionsOf = (s) => {
    if (Array.isArray(s.deductions) && s.deductions.length) {
      return s.deductions
        .filter((d) => ['FEED', 'FEED_DEBIT'].includes(d.type))
        .reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
    }
    return 0;
  };

  // Period net is netPayable. amountPayable is wallet position currently
  // payable and must not be reported as the month's net activity.
  const totalNetPayable = sumField(settlements, 'netPayable', 'periodNet');
  const totalPayable = settlements.reduce((sum, s) => sum + payableOf(s), 0);
  const totalPaid = settled.reduce((sum, s) => {
    const paid = s.amountPaid != null ? Number(s.amountPaid) : payableOf(s);
    return sum + (Number.isFinite(paid) ? paid : 0);
  }, 0);

  const summary = {
    totalCount: settlements.length,
    // Real model statuses (not legacy pending/paid/cancelled)
    pendingCount: open.length,
    paidCount: settled.length,
    mismatchCount: mismatch.length,
    cancelledCount: 0,
    totalGross: sumField(settlements, 'grossMilkEarnings', 'grossEarnings'),
    totalFeedDeductions: settlements.reduce((sum, s) => sum + feedDeductionsOf(s), 0),
    totalOtherDeductions: settlements.reduce(
      (sum, s) => sum + Math.max(0, Number(s.totalDeductions || 0) - feedDeductionsOf(s)),
      0
    ),
    totalBonuses: sumField(settlements, 'bonuses'),
    totalNetPayable,
    totalPayable,
    totalPaid,
    totalPendingAmount: open.reduce((sum, s) => sum + payableOf(s), 0),
  };

  return { summary, details: settlements };
};

module.exports = { fetchSettlementData, buildSettlement, OPEN_STATUSES, SETTLED_STATUSES };
