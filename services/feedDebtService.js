const { round2 } = require('./settlementMath');

const FEED_ACCOUNTING_MODELS = Object.freeze({
  DEFERRED_DEBT: 'DEFERRED_DEBT',
  LEGACY_WALLET_DEBIT: 'LEGACY_WALLET_DEBIT',
  CASH_SALE: 'CASH_SALE',
});

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const formatSettlementPeriodLabel = (year, month) => {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
  return `${MONTH_NAMES[m - 1]} ${y}`;
};

const formatRecoveryPeriod = (allocationOrPeriod) => {
  if (!allocationOrPeriod) return null;
  const year = allocationOrPeriod.year ?? allocationOrPeriod.recoveryYear ?? null;
  const month = allocationOrPeriod.month ?? allocationOrPeriod.recoveryMonth ?? null;
  const label =
    allocationOrPeriod.label ||
    allocationOrPeriod.recoveryPeriodLabel ||
    formatSettlementPeriodLabel(year, month);
  if (year == null || month == null) return null;
  return { year: Number(year), month: Number(month), label };
};

/**
 * Classify a feed transaction without mutating historical records.
 * Explicit DEFERRED_DEBT marker wins; absent marker on a balance feed sale is
 * legacy immediate-wallet-debit behavior.
 */
const getFeedAccountingModel = (transaction) => {
  if (!transaction || transaction.type !== 'feed') return null;
  if (transaction.paymentMethod === 'cash') return FEED_ACCOUNTING_MODELS.CASH_SALE;
  if (transaction.feedAccountingModel === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT) {
    return FEED_ACCOUNTING_MODELS.DEFERRED_DEBT;
  }
  return FEED_ACCOUNTING_MODELS.LEGACY_WALLET_DEBIT;
};

const isDeferredFeedDebt = (transaction) =>
  getFeedAccountingModel(transaction) === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT;

const serializeFeedAllocation = (allocation) => {
  if (!allocation) return null;
  const a = typeof allocation.toObject === 'function' ? allocation.toObject() : allocation;
  return {
    _id: a._id,
    transactionId: a.transactionId || null,
    kind: a.kind,
    originalFeedPeriodKey: a.originalFeedPeriodKey || null,
    intendedYear: a.intendedYear ?? null,
    intendedMonth: a.intendedMonth ?? null,
    year: a.year,
    month: a.month,
    periodLabel: formatSettlementPeriodLabel(a.year, a.month),
    feedAccountingModel: a.feedAccountingModel || null,
    amount: round2(Number(a.amount) || 0),
    delta: round2(Number(a.delta) || 0),
    status: a.status,
    appliedSettlementId: a.appliedSettlementId || null,
    appliedAt: a.appliedAt || null,
    createsWalletMovement: false,
  };
};

/**
 * Derive separate feed-debt buckets from the append-only allocation subledger.
 * Wallet balance/ledger rows are deliberately never consulted here.
 */
const summarizeFeedAllocations = (allocations = []) => {
  const list = (Array.isArray(allocations) ? allocations : [])
    .map((a) => (typeof a.toObject === 'function' ? a.toObject() : a))
    .filter(Boolean);

  let allocatedAmount = 0;
  let recoveredAmount = 0;
  let reversedAmount = 0;
  let appliedReversedAmount = 0;
  let plannedNet = 0;
  let appliedNet = 0;
  let deferredAllocatedAmount = 0;
  let deferredRecoveredAmount = 0;
  let deferredReversedAmount = 0;
  let deferredPlannedNet = 0;
  let deferredAppliedNet = 0;
  let legacyAllocatedAmount = 0;
  let legacyRecoveredAmount = 0;

  const periodMap = new Map();
  for (const a of list) {
    const amount = round2(Number(a.amount) || 0);
    const delta = round2(Number(a.delta) || 0);
    const isReversal = a.kind === 'REVERSAL_CREDIT';
    const isDeferred = a.feedAccountingModel === 'DEFERRED_DEBT';
    if (isReversal) {
      reversedAmount = round2(reversedAmount + amount);
      if (isDeferred) deferredReversedAmount = round2(deferredReversedAmount + amount);
      if (a.status === 'APPLIED') appliedReversedAmount = round2(appliedReversedAmount + amount);
    } else {
      allocatedAmount = round2(allocatedAmount + amount);
      if (isDeferred) deferredAllocatedAmount = round2(deferredAllocatedAmount + amount);
      else legacyAllocatedAmount = round2(legacyAllocatedAmount + amount);
      if (a.status === 'APPLIED') {
        recoveredAmount = round2(recoveredAmount + delta);
        if (isDeferred) deferredRecoveredAmount = round2(deferredRecoveredAmount + delta);
        else legacyRecoveredAmount = round2(legacyRecoveredAmount + delta);
      }
    }
    if (a.status === 'APPLIED') {
      appliedNet = round2(appliedNet + delta);
      if (isDeferred) deferredAppliedNet = round2(deferredAppliedNet + delta);
    } else {
      plannedNet = round2(plannedNet + delta);
      if (isDeferred) deferredPlannedNet = round2(deferredPlannedNet + delta);
    }

    if (a.year != null && a.month != null) {
      const key = `${a.year}-${String(a.month).padStart(2, '0')}`;
      if (!periodMap.has(key)) {
        periodMap.set(key, {
          year: Number(a.year),
          month: Number(a.month),
          label: formatSettlementPeriodLabel(a.year, a.month),
          plannedDelta: 0,
          appliedDelta: 0,
          allocationCount: 0,
          reversalCount: 0,
        });
      }
      const row = periodMap.get(key);
      row.allocationCount += 1;
      if (isReversal) row.reversalCount += 1;
      if (a.status === 'APPLIED') row.appliedDelta = round2(row.appliedDelta + delta);
      else row.plannedDelta = round2(row.plannedDelta + delta);
    }
  }

  const recoveryPeriods = [...periodMap.values()].sort((a, b) =>
    a.year !== b.year ? a.year - b.year : a.month - b.month
  );
  const deferredList = list.filter((a) => a.feedAccountingModel === 'DEFERRED_DEBT');
  const periodList = deferredList.length > 0 ? deferredList : list;
  const plannedCharge = periodList
    .filter((a) => a.kind !== 'REVERSAL_CREDIT' && a.status === 'PLANNED')
    .sort((a, b) => (a.year - b.year) || (a.month - b.month));
  const appliedCharge = periodList
    .filter((a) => a.kind !== 'REVERSAL_CREDIT' && a.status === 'APPLIED')
    .sort((a, b) => (a.year - b.year) || (a.month - b.month));

  const next = plannedCharge[0] || null;
  const latestApplied = appliedCharge.length ? appliedCharge[appliedCharge.length - 1] : null;
  const recoveryPeriod = formatRecoveryPeriod(next || latestApplied || periodList[0]);
  const deferredOutstandingAmount = round2(Math.max(0, deferredPlannedNet));

  return {
    allocatedAmount: round2(allocatedAmount),
    recoveredAmount: round2(recoveredAmount),
    reversedAmount: round2(reversedAmount),
    appliedReversedAmount: round2(appliedReversedAmount),
    outstandingAmount: round2(Math.max(0, plannedNet)),
    plannedCreditAmount: round2(Math.max(0, -plannedNet)),
    plannedNet: round2(plannedNet),
    appliedNet: round2(appliedNet),
    deferredAllocatedAmount: round2(deferredAllocatedAmount),
    deferredRecoveredAmount: round2(deferredRecoveredAmount),
    deferredReversedAmount: round2(deferredReversedAmount),
    deferredOutstandingAmount,
    deferredPlannedNet: round2(deferredPlannedNet),
    deferredAppliedNet: round2(deferredAppliedNet),
    legacyAllocatedAmount: round2(legacyAllocatedAmount),
    legacyRecoveredAmount: round2(legacyRecoveredAmount),
    recoveryPeriod,
    nextRecoveryPeriod: formatRecoveryPeriod(next),
    recoveryPeriods,
    allocations: list.map(serializeFeedAllocation).filter(Boolean),
  };
};

module.exports = {
  FEED_ACCOUNTING_MODELS,
  MONTH_NAMES,
  formatSettlementPeriodLabel,
  formatRecoveryPeriod,
  getFeedAccountingModel,
  isDeferredFeedDebt,
  serializeFeedAllocation,
  summarizeFeedAllocations,
};
