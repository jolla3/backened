// services/settlementMath.js
//
// Pure accounting helpers. No mongoose.
//
// V2 settlement model (calendar milk month in Africa/Nairobi):
//   E = openingDebtCarry (<= 0) + milkEarnings - feedRecovery - otherDeductions
//   S = max(E, 0)               // settlement amount / wallet transfer magnitude
//   D = max(-E, 0)              // debt carried to the next settlement
//   L = S - amountPaid - writtenOffNet
//
const {
  DEBIT_TYPES,
  SIGNED_TYPES,
  MILK_EARNING_TYPES,
  OTHER_DEDUCTION_TYPES,
} = require('../models/ledgerTypes');
const { getKenyaDateString, parseKenyaDate } = require('../utils/dateUtils');

const CENT = 0.01;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const createFarmerBalanceSnapshot = (storedBalance) => {
  const rawBalance = Number(storedBalance ?? 0);
  if (!Number.isFinite(rawBalance)) {
    throw new Error('Farmer balance is not a finite number');
  }
  return {
    rawBalance,
    roundedBalance: round2(rawBalance),
  };
};

const amountsMatch = (a, b) => Math.abs(round2(a) - round2(b)) < CENT;

const money = (n) => {
  const v = round2(Number(n));
  if (!Number.isFinite(v)) {
    throw new Error('Monetary value is not a finite number');
  }
  return v;
};

const toYearMonthString = (year, month) => (
  `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`
);

const addMonths = (year, month, delta) => {
  const index = Number(year) * 12 + (Number(month) - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
};

/** Africa/Nairobi calendar month half-open period: [month start, next month start) */
const getPeriodBounds = (year, month) => {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
    throw new Error(`Invalid period year/month: ${year}-${month}`);
  }
  const periodStartYmd = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
  const next = addMonths(y, m, 1);
  const nextPeriodStartYmd = `${String(next.year).padStart(4, '0')}-${String(next.month).padStart(2, '0')}-01`;
  const periodStart = parseKenyaDate(periodStartYmd);
  const nextPeriodStart = parseKenyaDate(nextPeriodStartYmd);
  const periodEnd = new Date(nextPeriodStart.getTime() - 1); // display only
  return {
    periodStart,
    periodEnd,
    nextPeriodStart,
    periodStartYmd,
    nextPeriodStartYmd,
    year: y,
    month: m,
    yearMonth: toYearMonthString(y, m),
  };
};

/** Nairobi calendar year/month for a Date or ISO string. */
const getNairobiYearMonth = (input) => {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid date for Nairobi year-month resolution');
  }
  const ymd = getKenyaDateString(date);
  const [year, month] = ymd.split('-').map(Number);
  return { year, month, yearMonth: toYearMonthString(year, month), ymd };
};

/** A period is closed once its exclusive nextPeriodStart is at/before now. */
const isPeriodClosed = (nextPeriodStart, now = new Date()) => {
  const boundary = nextPeriodStart instanceof Date
    ? nextPeriodStart
    : new Date(nextPeriodStart);
  if (Number.isNaN(boundary.getTime())) return false;
  return boundary.getTime() <= now.getTime();
};

/**
 * perTypeTotals: { [ledgerType]: { total, litres? } } for ONE period only.
 * Legacy helper retained for compatibility; v2 uses computeSettlementEntitlement.
 */
const computePeriodSettlement = (perTypeTotals = {}) => {
  const grossMilkLitres = Number(perTypeTotals.MILK_CREDIT?.litres) || 0;
  const grossMilkEarnings = Number(perTypeTotals.MILK_CREDIT?.total) || 0;
  const bonuses = Number(perTypeTotals.BONUS?.total) || 0;

  const adjustments = round2(
    SIGNED_TYPES.reduce((sum, t) => sum + (Number(perTypeTotals[t]?.total) || 0), 0)
  );

  const deductions = [];
  let totalDeductions = 0;
  for (const debitType of DEBIT_TYPES) {
    const amt = Number(perTypeTotals[debitType]?.total) || 0;
    if (amt !== 0) {
      const magnitude = Math.abs(amt);
      totalDeductions = round2(totalDeductions + magnitude);
      deductions.push({
        type: debitType,
        amount: magnitude,
        description: `${debitType.replace(/_/g, ' ')} for the period`,
      });
    }
  }

  const periodNet = round2(grossMilkEarnings + bonuses + adjustments - totalDeductions);
  const hadActivity =
    grossMilkEarnings !== 0 ||
    totalDeductions !== 0 ||
    bonuses !== 0 ||
    adjustments !== 0;

  return {
    grossMilkLitres,
    grossMilkEarnings: round2(grossMilkEarnings),
    bonuses: round2(bonuses),
    adjustments,
    deductions,
    totalDeductions,
    periodNet,
    // aliases for older call sites
    netPayable: periodNet,
    hadActivity,
  };
};

/**
 * V2 entitlement calculation.
 * openingDebtCarry is the signed opening position (<= 0, i.e. -priorDebtCarry).
 * feedRecovery is the net positive recovery due (can be negative when recovery
 * credits exceed charges in the period).
 */
const computeSettlementEntitlement = ({
  openingDebtCarry = 0,
  milkEarnings = 0,
  feedRecovery = 0,
  otherDeductions = 0,
} = {}) => {
  const opening = money(openingDebtCarry);
  if (opening > 0.001) {
    throw new Error('openingDebtCarry can never be a positive prior entitlement');
  }
  const normalizedOpening = opening > 0 ? 0 : opening;
  const milk = money(milkEarnings);
  const feed = money(feedRecovery);
  const other = money(otherDeductions);
  const entitlement = round2(normalizedOpening + milk - feed - other);
  const settlementAmount = entitlement > 0 ? entitlement : 0;
  const debtCarry = entitlement < 0 ? money(-entitlement) : 0;
  return {
    openingDebtCarry: normalizedOpening,
    milkEarnings: milk,
    feedRecovery: feed,
    otherDeductions: other,
    settlementEntitlement: entitlement,
    settlementAmount,
    debtCarry,
  };
};

/** Per-settlement liability derived from locked v2 fields (never stored twice). */
const computeOutstandingLiability = (settlement = {}) => {
  if (Number(settlement.accountingVersion) !== 2) return null;
  const settlementAmount = money(settlement.settlementAmount || 0);
  const amountPaid = money(settlement.amountPaid || 0);
  const writtenOffNet = money(settlement.writtenOffNet || 0);
  const pendingReserved = money(settlement.pendingReserved || 0);
  const outstanding = round2(settlementAmount - amountPaid - writtenOffNet);
  return {
    settlementAmount,
    amountPaid,
    writtenOffNet,
    pendingReserved,
    outstandingLiability: outstanding,
    unreservedLiability: round2(outstanding - pendingReserved),
    totalUnallocatedCapacity: round2(
      settlementAmount - amountPaid - pendingReserved - writtenOffNet
    ),
  };
};

/**
 * Split a closing balance into payable vs debt.
 * NEVER returns a negative amountPayable / payableToFarmer.
 */
const splitPosition = (closingBalance) => {
  const pos = money(closingBalance);
  const amountPayable = pos > 0 ? pos : 0;
  const amountOwedToCoop = pos < 0 ? money(-pos) : 0;
  return {
    closingBalance: pos,
    netPosition: pos, // alias
    amountPayable,
    amountOwedToCoop,
    // aliases used across the codebase
    payableToFarmer: amountPayable,
    amountOwedByFarmer: amountOwedToCoop,
  };
};

/**
 * openingBalance = ledger position strictly before periodStart
 * periodNet      = activity inside the period only
 */
const computeSettlementPosition = (openingBalance, periodNet) => {
  const opening = money(openingBalance);
  const period = money(periodNet);
  const closingBalance = round2(opening + period);
  return {
    openingBalance: opening,
    periodNet: period,
    ...splitPosition(closingBalance),
  };
};

const computeClosingBalances = ({
  payableToFarmer,
  amountOwedByFarmer,
  amountPaidOut,
} = {}) => {
  const paid = money(amountPaidOut || 0);
  const payable = money(payableToFarmer || 0);
  const owed = money(amountOwedByFarmer || 0);
  return {
    closingPayableToFarmer: round2(Math.max(payable - paid, 0)),
    // Debt is not cleared by settlement/payment of “payable”
    closingAmountOwedByFarmer: owed,
  };
};

/**
 * @deprecated Prefer computeSettlementPosition.
 * totalPayable is ONLY the non-negative payout amount (never net position).
 */
const computeTotalPayable = (openingBalance, periodNet) => {
  const r = computeSettlementPosition(openingBalance, periodNet);
  return {
    openingBalance: r.openingBalance,
    netPayable: r.periodNet,
    periodNet: r.periodNet,
    closingBalance: r.closingBalance,
    netPosition: r.closingBalance,
    // CRITICAL: must not be negative
    totalPayable: r.amountPayable,
    amountPayable: r.amountPayable,
    amountOwedToCoop: r.amountOwedToCoop,
    payableToFarmer: r.amountPayable,
    amountOwedByFarmer: r.amountOwedToCoop,
  };
};

/** @deprecated Prefer computeClosingBalances */
const computeClosingOutstandingBalance = (totalPayable, resolutionAmount) =>
  round2(money(totalPayable) - money(resolutionAmount));

module.exports = {
  round2,
  createFarmerBalanceSnapshot,
  money,
  amountsMatch,
  addMonths,
  getPeriodBounds,
  getNairobiYearMonth,
  isPeriodClosed,
  computePeriodSettlement,
  computeSettlementEntitlement,
  computeOutstandingLiability,
  splitPosition,
  computeSettlementPosition,
  computeClosingBalances,
  computeTotalPayable,
  computeClosingOutstandingBalance,
  MILK_EARNING_TYPES,
  OTHER_DEDUCTION_TYPES,
};
