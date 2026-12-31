const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const SettlementBatch = require('../models/SettlementBatch');
const Settlement = require('../models/settlement');
const {
  ensurePeriodGuard,
  incrementAllocationRevisionPreLock,
  isAllocatableBatchStatus,
  PeriodLockedError,
} = require('../utils/settlementPeriodGuard');
const {
  getPeriodBounds,
  addMonths,
  getNairobiYearMonth,
  round2,
} = require('./settlementMath');

const MAX_TARGET_MONTHS = 120;

const retryableConflict = (message = 'Period guard changed concurrently; retry with a fresh read.') => {
  const error = new Error(message);
  error.code = 'WRITE_CONFLICT';
  error.statusCode = 409;
  return error;
};

const toInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
};

const assertSession = (session) => {
  if (!session) {
    throw new Error('Feed recovery allocations require a MongoDB transaction session');
  }
};

/** Settlement calendar month containing the frozen feed period end date. */
const getSettlementMonthForFeedPeriod = (feedPeriod) => {
  if (!feedPeriod) {
    const error = new Error('Feed transaction is missing its frozen feedPeriod snapshot');
    error.code = 'FEED_PERIOD_MISSING';
    error.statusCode = 409;
    throw error;
  }
  const periodEnd = feedPeriod.periodEnd || feedPeriod.periodKey;
  let year;
  let month;
  if (typeof periodEnd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(periodEnd)) {
    [year, month] = periodEnd.split('-').map(Number);
  } else if (periodEnd instanceof Date && !Number.isNaN(periodEnd.getTime())) {
    const ym = getNairobiYearMonth(periodEnd);
    year = ym.year;
    month = ym.month;
  } else {
    const error = new Error('Feed period snapshot has no valid periodEnd/periodKey');
    error.code = 'FEED_PERIOD_INVALID';
    error.statusCode = 409;
    throw error;
  }
  return { year, month, periodKey: typeof periodEnd === 'string' ? periodEnd : feedPeriod.periodKey };
};

/**
 * Resolve the earliest allocatable (pre-lock) settlement month at/after a
 * starting month. Both allocation and settlement lock write the same
 * SettlementBatch guard document, so concurrent lock/allocation serializes.
 */
const resolveAllocationTarget = async ({
  cooperativeId,
  startYear,
  startMonth,
  session,
  userId = null,
}) => {
  assertSession(session);
  let candidate = addMonths(startYear, startMonth, 0);
  for (let offset = 0; offset < MAX_TARGET_MONTHS; offset += 1) {
    const { year, month } = candidate;
    const bounds = getPeriodBounds(year, month);
    let batch = await SettlementBatch.findOne({ cooperativeId, year, month }).session(session);
    if (!batch) {
      batch = await ensurePeriodGuard({
        cooperativeId,
        year,
        month,
        bounds,
        session,
        userId,
      });
    }
    if (!batch) {
      throw new Error(`Unable to ensure settlement period guard for ${year}-${month}`);
    }
    if (isAllocatableBatchStatus(batch.status)) {
      try {
        const updated = await incrementAllocationRevisionPreLock({
          cooperativeId,
          year,
          month,
          bounds,
          session,
          userId,
        });
        return {
          year,
          month,
          batch: updated,
          redirected: offset > 0,
          monthsAdvanced: offset,
        };
      } catch (error) {
        if (error instanceof PeriodLockedError || error.code === 'PERIOD_NOT_OPEN') {
          // A concurrent lock won the guard row. Redirect to the next month.
          candidate = addMonths(year, month, 1);
          continue;
        }
        if (error.code === 'PERIOD_REVISION_CONFLICT' || error.code === 'WRITE_CONFLICT') {
          throw error;
        }
        throw error;
      }
    }
    // Locked or non-allocatable batch -> next month.
    candidate = addMonths(year, month, 1);
  }
  const error = new Error('No open settlement month available for feed recovery allocation');
  error.code = 'NO_OPEN_SETTLEMENT_PERIOD';
  error.statusCode = 409;
  throw error;
};

const findExistingAllocationBySource = async ({
  cooperativeId,
  sourceKey,
  session,
}) => FeedRecoveryAllocation.findOne({ cooperativeId, sourceKey }).session(session).lean();

const createAllocationDocument = async (doc, session) => {
  try {
    const [created] = await FeedRecoveryAllocation.create([doc], { session });
    return created;
  } catch (error) {
    if (error && error.code === 11000) {
      const existing = await findExistingAllocationBySource({
        cooperativeId: doc.cooperativeId,
        sourceKey: doc.sourceKey,
        session,
      });
      if (existing) return existing;
      throw retryableConflict('Feed allocation source key collided concurrently; retry.');
    }
    throw error;
  }
};

/**
 * Create the single original/late recovery allocation for a balance-funded
 * feed sale line. Cash sales never call this. Must run in the same MongoDB
 * transaction as the Transaction/wallet/stock writes.
 */
const createOriginalAllocationForTransaction = async ({
  transaction,
  cooperativeId,
  createdBy = null,
  reason = null,
  session,
}) => {
  assertSession(session);
  if (!transaction) throw new Error('transaction is required');
  if (transaction.type !== 'feed') return null;
  if (transaction.status !== 'completed') return null;
  if (transaction.paymentMethod !== 'balance') return null;

  const amount = round2(transaction.cost || 0);
  if (!(amount > 0)) return null;

  const coopId = transaction.cooperativeId || cooperativeId;
  const sourceKey = `FEED_CHARGE:${transaction._id}`;
  const existing = await findExistingAllocationBySource({
    cooperativeId: coopId,
    sourceKey,
    session,
  });
  if (existing) return existing;

  const intended = getSettlementMonthForFeedPeriod(transaction.feedPeriod);
  const target = await resolveAllocationTarget({
    cooperativeId: coopId,
    startYear: intended.year,
    startMonth: intended.month,
    session,
    userId: createdBy,
  });
  const kind =
    target.redirected || target.year !== intended.year || target.month !== intended.month
      ? 'LATE_RECOVERY'
      : 'ORIGINAL';

  const doc = {
    cooperativeId: coopId,
    farmerId: transaction.farmer_id,
    transactionId: transaction._id,
    originalLineId: String(transaction._id),
    kind,
    sourceKey,
    idempotencyKey: `FEED_ALLOCATION:${coopId}:${transaction._id}`,
    originalFeedPeriodKey: intended.periodKey,
    originalFeedPeriod: transaction.feedPeriod,
    intendedYear: intended.year,
    intendedMonth: intended.month,
    year: target.year,
    month: target.month,
    amount,
    delta: amount,
    feedAccountingModel:
      transaction.feedAccountingModel === 'DEFERRED_DEBT'
        ? 'DEFERRED_DEBT'
        : 'LEGACY_WALLET_DEBIT',
    status: 'PLANNED',
    reason: reason || (kind === 'LATE_RECOVERY'
      ? 'Late feed recovery assigned to earliest open settlement'
      : 'Original feed recovery allocation'),
    createdBy: createdBy || undefined,
    metadata: {
      productId: transaction.product_id ? String(transaction.product_id) : null,
      quantity: transaction.quantity,
      purchaseId: transaction.purchaseId ? String(transaction.purchaseId) : null,
      receiptNumber: transaction.receipt_num,
    },
  };
  return createAllocationDocument(doc, session);
};

/**
 * Create the single REVERSAL_CREDIT allocation for a balance-funded feed
 * return. The linked FEED_REVERSAL_CREDIT wallet movement is posted separately
 * by the return service; this function touches only the allocation subledger.
 */
const createReversalCreditAllocation = async ({
  feedReturn,
  originalTransaction,
  amount,
  createdBy = null,
  reason = null,
  session,
}) => {
  assertSession(session);
  const coopId = feedReturn.cooperativeId;
  const sourceKey = `FEED_RETURN:${feedReturn._id}`;
  const existing = await findExistingAllocationBySource({
    cooperativeId: coopId,
    sourceKey,
    session,
  });
  if (existing) return existing;

  const originalAllocation = await FeedRecoveryAllocation.findOne({
    cooperativeId: coopId,
    sourceKey: `FEED_CHARGE:${originalTransaction._id}`,
  }).session(session);

  let startYear;
  let startMonth;
  let originalAllocationId = null;
  let intended = null;
  try {
    intended = getSettlementMonthForFeedPeriod(originalTransaction.feedPeriod);
  } catch {
    intended = null;
  }

  if (originalAllocation) {
    originalAllocationId = originalAllocation._id;
    if (originalAllocation.status === 'PLANNED') {
      // Same settlement month if still pre-lock; if a lock won concurrently the
      // resolver advances to the next open month.
      startYear = originalAllocation.year;
      startMonth = originalAllocation.month;
    } else {
      // Applied to a locked/closed settlement: credit next future open period.
      let appliedYear = originalAllocation.year;
      let appliedMonth = originalAllocation.month;
      if (originalAllocation.appliedSettlementId) {
        const appliedSettlement = await Settlement.findOne({
          _id: originalAllocation.appliedSettlementId,
          cooperativeId: coopId,
        })
          .select('year month')
          .session(session)
          .lean();
        if (appliedSettlement) {
          appliedYear = appliedSettlement.year;
          appliedMonth = appliedSettlement.month;
        }
      }
      const next = addMonths(appliedYear, appliedMonth, 1);
      startYear = next.year;
      startMonth = next.month;
    }
  } else if (intended) {
    startYear = intended.year;
    startMonth = intended.month;
  } else {
    const now = getNairobiYearMonth(new Date());
    startYear = now.year;
    startMonth = now.month;
  }

  const target = await resolveAllocationTarget({
    cooperativeId: coopId,
    startYear,
    startMonth,
    session,
    userId: createdBy,
  });

  const creditAmount = round2(amount);
  if (!(creditAmount > 0)) throw new Error('Recovery credit amount must be positive');

  const doc = {
    cooperativeId: coopId,
    farmerId: feedReturn.farmerId,
    transactionId: originalTransaction._id,
    feedReturnId: feedReturn._id,
    originalLineId: String(originalTransaction._id),
    originalAllocationId: originalAllocationId || undefined,
    kind: 'REVERSAL_CREDIT',
    sourceKey,
    idempotencyKey: `FEED_REVERSAL_CREDIT:${coopId}:${feedReturn._id}`,
    originalFeedPeriodKey:
      feedReturn.originalFeedPeriodKey ||
      originalAllocation?.originalFeedPeriodKey ||
      intended?.periodKey,
    originalFeedPeriod:
      feedReturn.originalFeedPeriod || originalTransaction.feedPeriod || undefined,
    intendedYear: intended?.year ?? originalAllocation?.intendedYear,
    intendedMonth: intended?.month ?? originalAllocation?.intendedMonth,
    year: target.year,
    month: target.month,
    amount: creditAmount,
    delta: -creditAmount,
    status: 'PLANNED',
    reason: reason || 'Feed return recovery credit',
    createdBy: createdBy || undefined,
    metadata: {
      feedReturnQuantity: feedReturn.quantity,
      refundMethod: feedReturn.refundMethod,
    },
  };
  return createAllocationDocument(doc, session);
};

/**
 * Claim all PLANNED allocations targeted at a settlement month. Each claim is
 * a conditional PLANNED -> APPLIED transition inside the settlement lock
 * transaction. Returns the net signed recovery due (positive reduces E).
 */
const claimPlannedAllocations = async ({
  cooperativeId,
  farmerId,
  year,
  month,
  settlementId,
  batchId,
  session,
}) => {
  assertSession(session);
  const planned = await FeedRecoveryAllocation.find({
    cooperativeId,
    farmerId,
    year,
    month,
    status: 'PLANNED',
  })
    .sort({ _id: 1 })
    .session(session);

  // Backfill accounting-model resolution for allocations created before the
  // marker field existed: inspect their immutable originating Transaction.
  const missingModelTxIds = [...new Set(
    planned
      .filter((a) => !a.feedAccountingModel && a.transactionId && a.kind !== 'REVERSAL_CREDIT')
      .map((a) => String(a.transactionId))
  )];
  let txModelsById = new Map();
  if (missingModelTxIds.length > 0 && Transaction && typeof Transaction.find === 'function') {
    const txs = await Transaction.find({
      _id: { $in: missingModelTxIds },
      cooperativeId,
    })
      .select('_id feedAccountingModel')
      .session(session)
      .lean();
    txModelsById = new Map(txs.map((tx) => [String(tx._id), tx.feedAccountingModel || null]));
  }

  let netRecovery = 0;
  let deferredFeedRecovery = 0;
  const ids = [];
  for (const allocation of planned) {
    const claimed = await FeedRecoveryAllocation.findOneAndUpdate(
      {
        _id: allocation._id,
        cooperativeId,
        farmerId,
        year,
        month,
        status: 'PLANNED',
      },
      {
        $set: {
          status: 'APPLIED',
          appliedSettlementId: settlementId,
          appliedBatchId: batchId,
          appliedAt: new Date(),
        },
      },
      { returnDocument: 'after', session }
    );
    if (!claimed) {
      throw retryableConflict('Feed recovery allocation changed concurrently during settlement lock; retry.');
    }
    const delta = Number(claimed.delta || 0);
    netRecovery = round2(netRecovery + delta);
    const model =
      claimed.feedAccountingModel ||
      txModelsById.get(String(claimed.transactionId)) ||
      null;
    if (
      model === 'DEFERRED_DEBT' &&
      claimed.kind !== 'REVERSAL_CREDIT' &&
      delta > 0
    ) {
      deferredFeedRecovery = round2(deferredFeedRecovery + delta);
    }
    ids.push(claimed._id);
  }
  return {
    allocations: planned,
    ids,
    feedRecovery: netRecovery,
    deferredFeedRecovery,
  };
};

/** Map farmerId -> net signed delta of PLANNED allocations for generation draft. */
const loadPlannedAllocationsByFarmer = async ({
  cooperativeId,
  farmerIds,
  year,
  month,
  session,
}) => {
  const query = FeedRecoveryAllocation.find({
    cooperativeId,
    year,
    month,
    status: 'PLANNED',
    ...(Array.isArray(farmerIds) ? { farmerId: { $in: farmerIds } } : {}),
  }).lean();
  if (session && typeof query.session === 'function') query.session(session);
  const rows = await query;
  const byFarmer = new Map();
  for (const row of rows) {
    const id = String(row.farmerId);
    if (!byFarmer.has(id)) {
      byFarmer.set(id, { totalDelta: 0, deferredRecovery: 0, allocations: [] });
    }
    const entry = byFarmer.get(id);
    const delta = Number(row.delta || 0);
    entry.totalDelta = round2(entry.totalDelta + delta);
    if (
      row.feedAccountingModel === 'DEFERRED_DEBT' &&
      row.kind !== 'REVERSAL_CREDIT' &&
      delta > 0
    ) {
      entry.deferredRecovery = round2(entry.deferredRecovery + delta);
    }
    entry.allocations.push(row);
  }
  return byFarmer;
};

const listAllocations = async (cooperativeId, filter = {}, { session = null, limit = 500 } = {}) => {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 1000);
  const query = FeedRecoveryAllocation.find({ cooperativeId, ...filter })
    .populate('farmerId', 'name farmer_code')
    .populate('transactionId', 'receipt_num productName quantity cost paymentMethod feedPeriod')
    .sort({ year: -1, month: -1, createdAt: -1 })
    .limit(safeLimit)
    .lean();
  if (session && typeof query.session === 'function') query.session(session);
  return query;
};

module.exports = {
  getSettlementMonthForFeedPeriod,
  resolveAllocationTarget,
  createOriginalAllocationForTransaction,
  createReversalCreditAllocation,
  claimPlannedAllocations,
  loadPlannedAllocationsByFarmer,
  listAllocations,
};
