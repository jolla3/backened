const mongoose = require('mongoose');
const Settlement = require('../../models/settlement');
const { getPeriodBounds } = require('../settlementMath');

const OPEN_STATUSES = ['GENERATED', 'MISMATCH', 'OVERRIDE_REQUESTED'];
const SETTLED_STATUSES = ['SETTLED'];

const fetchSettlementData = async (year, month, cooperativeId) => {
  const { periodStart, periodEnd, nextPeriodStart } = getPeriodBounds(year, month);
  const coopId = new mongoose.Types.ObjectId(cooperativeId);

  const settlements = await Settlement.find({
    cooperativeId: coopId,
    $or: [
      { year: Number(year), month: Number(month) },
      { periodStart: { $gte: periodStart, $lt: nextPeriodStart } },
    ],
  }).lean();

  return { settlements, period: { periodStart, periodEnd, nextPeriodStart, year, month } };
};

const r2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

const buildSettlement = (data) => {
  const { settlements } = data;

  const isV2 = (s) => Number(s.accountingVersion) === 2;
  const open = settlements.filter((s) => OPEN_STATUSES.includes(s.status));
  const settled = settlements.filter((s) => SETTLED_STATUSES.includes(s.status));
  const mismatch = settlements.filter((s) => s.status === 'MISMATCH');

  // Canonical payable: v2 uses settlementAmount; legacy rows keep their legacy
  // alias read-only and are explicitly counted as unbaselined exceptions.
  const payableOf = (s) => {
    if (isV2(s)) return Number(s.settlementAmount) || 0;
    return Number(
      s.amountPayable ??
        s.payableToFarmer ??
        s.totalPayable ??
        0
    ) || 0;
  };

  const explicitPaidOf = (s) => {
    // Missing amountPaid is NEVER treated as full payable.
    const n = s.amountPaid;
    return n == null || !Number.isFinite(Number(n)) ? 0 : Number(n);
  };

  const sumField = (rows, ...keys) =>
    rows.reduce((sum, s) => {
      for (const k of keys) {
        if (s[k] != null && Number.isFinite(Number(s[k]))) return sum + Number(s[k]);
      }
      return sum;
    }, 0);

  const v2Settled = settled.filter(isV2);
  const feedDeductionsOf = (s) => {
    if (isV2(s)) return Number(s.feedRecovery) || 0;
    if (Array.isArray(s.deductions) && s.deductions.length) {
      return s.deductions
        .filter((d) => ['FEED', 'FEED_DEBIT'].includes(d.type))
        .reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
    }
    return 0;
  };

  const totalNetPayable = sumField(settlements, 'netPayable', 'periodNet');
  const totalPayable = settlements.reduce((sum, s) => sum + payableOf(s), 0);
  const totalPaid = settled.reduce((sum, s) => sum + explicitPaidOf(s), 0);

  const totalV2OutstandingLiability = r2(
    v2Settled.reduce((sum, s) => {
      const l = (Number(s.settlementAmount) || 0) - explicitPaidOf(s) - (Number(s.writtenOffNet) || 0);
      return sum + l;
    }, 0)
  );

  const exceptions = settlements
    .filter((s) => !isV2(s))
    .map((s) => ({
      code: 'LEGACY_UNBASELINED',
      settlementId: s._id,
      settlementNumber: s.settlementNumber,
      message: 'Legacy settlement is not baselined to v2 accounting; amountPaid missing means unknown, not full payment',
    }));

  const summary = {
    totalCount: settlements.length,
    pendingCount: open.length,
    paidCount: settled.length,
    mismatchCount: mismatch.length,
    cancelledCount: 0,
    totalGross: sumField(settlements, 'grossMilkEarnings', 'grossEarnings'),
    totalFeedDeductions: r2(settlements.reduce((sum, s) => sum + feedDeductionsOf(s), 0)),
    totalOtherDeductions: r2(settlements.reduce((sum, s) => {
      if (isV2(s)) return sum + (Number(s.otherDeductions) || 0);
      return sum + Math.max(0, Number(s.totalDeductions || 0) - feedDeductionsOf(s));
    }, 0)),
    totalBonuses: sumField(settlements, 'bonuses'),
    totalNetPayable,
    totalPayable,
    totalPaid,
    totalPendingAmount: open.reduce((sum, s) => sum + payableOf(s), 0),

    // V2 canonical settlement/payment/liability split. Labels are explicit:
    // settlement amount is not cash paid; SETTLED is not PAYED.
    accountingVersion: 2,
    v2SettlementCount: settlements.filter(isV2).length,
    legacyUnbaselinedCount: settlements.filter((s) => !isV2(s)).length,
    totalSettlementEntitlement: r2(
      settlements.filter(isV2).reduce((sum, s) => sum + (Number(s.settlementEntitlement) || 0), 0)
    ),
    totalSettlementAmount: r2(
      settlements.filter(isV2).reduce((sum, s) => sum + (Number(s.settlementAmount) || 0), 0)
    ),
    totalWalletTransfer: r2(
      v2Settled.reduce((sum, s) => sum + (Number(s.settlementAmount) || 0), 0)
    ),
    totalConfirmedPaid: r2(v2Settled.reduce((sum, s) => sum + explicitPaidOf(s), 0)),
    totalPendingReserved: r2(
      v2Settled.reduce((sum, s) => sum + (Number(s.pendingReserved) || 0), 0)
    ),
    totalWrittenOffNet: r2(
      v2Settled.reduce((sum, s) => sum + (Number(s.writtenOffNet) || 0), 0)
    ),
    totalOutstandingLiability: totalV2OutstandingLiability,
    totalDebtCarry: r2(
      settlements.filter(isV2).reduce((sum, s) => sum + (Number(s.debtCarry) || 0), 0)
    ),
    totalOpeningDebtCarry: r2(
      settlements.filter(isV2).reduce((sum, s) => sum + Math.max(-(Number(s.openingDebtCarry) || 0), 0), 0)
    ),
    totalMilkEarnings: r2(
      settlements.filter(isV2).reduce((sum, s) => sum + (Number(s.milkEarnings) || 0), 0)
    ),
    totalFeedRecovery: r2(
      settlements.filter(isV2).reduce((sum, s) => sum + (Number(s.feedRecovery) || 0), 0)
    ),
    exceptions,
  };

  const details = settlements.map((s) => {
    if (!isV2(s)) {
      return {
        ...s,
        isV2: false,
        unbaselined: true,
        // Missing amountPaid is unknown, never substituted with payable.
        amountPaid: s.amountPaid == null ? null : Number(s.amountPaid),
        outstandingLiability: null,
        pendingReserved: null,
        writtenOffNet: null,
      };
    }
    const locked = s.status === 'SETTLED';
    const amountPaid = s.amountPaid == null ? 0 : Number(s.amountPaid) || 0;
    const writtenOffNet = Number(s.writtenOffNet) || 0;
    const pendingReserved = Number(s.pendingReserved) || 0;
    const outstandingLiability = locked
      ? r2((Number(s.settlementAmount) || 0) - amountPaid - writtenOffNet)
      : null;
    return {
      ...s,
      isV2: true,
      accountingVersion: 2,
      amountPaid: locked ? amountPaid : null,
      pendingReserved: locked ? pendingReserved : 0,
      writtenOffNet: locked ? writtenOffNet : 0,
      outstandingLiability,
      unreservedLiability: locked ? r2(Math.max(outstandingLiability - pendingReserved, 0)) : null,
    };
  });

  return { summary, details };
};

module.exports = { fetchSettlementData, buildSettlement, OPEN_STATUSES, SETTLED_STATUSES };
