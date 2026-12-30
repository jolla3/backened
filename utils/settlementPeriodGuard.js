// Per-cooperative accounting-period guard built on the existing SettlementBatch
// unique (cooperativeId, year, month) row. No new collection is introduced.
const SettlementBatch = require('../models/SettlementBatch');
const { getPeriodBounds } = require('../services/settlementMath');

const PERIOD_OPEN_STATUS = 'OPEN';
const PRE_LOCK_ALLOCATION_STATUSES = ['OPEN', 'GENERATING', 'GENERATED', 'APPROVED'];
const LOCKED_BATCH_STATUSES = ['SETTLING', 'PARTIALLY_SETTLED', 'SETTLED', 'CLOSED'];
const isAllocatableBatchStatus = (status) => PRE_LOCK_ALLOCATION_STATUSES.includes(status);
const DEFAULT_GUARD_FIELDS = {
  totalFarmers: 0,
  totalSkippedFarmers: 0,
  totalGrossMilkLitres: 0,
  totalGrossMilkEarnings: 0,
  totalDeductions: 0,
  totalBonuses: 0,
  totalOpeningBalance: 0,
  totalNetPayable: 0,
  totalPayable: 0,
  totalPayableToFarmers: 0,
  totalOwedByFarmers: 0,
  averageMilkRatePerLitre: 0,
  highestSettlement: 0,
  lowestSettlement: 0,
  totalSettledFarmers: 0,
  totalMismatchedFarmers: 0,
};

class PeriodLockedError extends Error {
  constructor(message, { status = null } = {}) {
    super(message);
    this.name = 'PeriodLockedError';
    this.code = 'PERIOD_LOCKED';
    this.statusCode = 409;
    if (status) this.batchStatus = status;
  }
}

const isLockedBatchStatus = (status) => LOCKED_BATCH_STATUSES.includes(status);

const withSession = (query, session) => (
  query && session && typeof query.session === 'function' ? query.session(session) : query
);

const findPeriodBatch = async ({ cooperativeId, year, month, session = null }) => (
  withSession(SettlementBatch.findOne({ cooperativeId, year, month }), session)
);

/**
 * Ensure the period guard row exists, creating an OPEN placeholder when absent.
 * The unique cooperative/year/month index makes concurrent upserts safe; the
 * duplicate-key loser re-reads the winner's row.
 */
const ensurePeriodGuard = async ({
  cooperativeId,
  year,
  month,
  bounds = null,
  session = null,
  userId = null,
} = {}) => {
  if (!cooperativeId) throw new Error('cooperativeId is required');
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('A valid year and month are required for the period guard');
  }
  const periodBounds = bounds || getPeriodBounds(year, month);
  const setOnInsert = {
    cooperativeId,
    year,
    month,
    periodStart: periodBounds.periodStart,
    periodEnd: periodBounds.periodEnd,
    nextPeriodStart: periodBounds.nextPeriodStart,
    status: PERIOD_OPEN_STATUS,
    allocationRevision: 0,
    generatedAt: null,
    generationLockedAt: null,
    ...DEFAULT_GUARD_FIELDS,
    ...(userId ? { generatedBy: userId } : {}),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const query = SettlementBatch.findOneAndUpdate(
        { cooperativeId, year, month },
        { $setOnInsert: setOnInsert },
        {
          upsert: true,
          returnDocument: 'after',
          setDefaultsOnInsert: true,
          ...(session ? { session } : {}),
        }
      );
      const doc = await query;
      if (doc) return doc;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
    const existing = await findPeriodBatch({ cooperativeId, year, month, session });
    if (existing) return existing;
  }
  throw new Error(`Unable to create period guard for ${year}-${String(month).padStart(2, '0')}`);
};

/**
 * Atomically increment the allocation revision only while the guard is OPEN.
 * Locked periods are rejected; a missing guard is created as OPEN first.
 */
const incrementAllocationRevision = async ({
  cooperativeId,
  year,
  month,
  bounds = null,
  session = null,
  userId = null,
  expectedRevision = null,
} = {}) => {
  if (!session) throw new Error('incrementAllocationRevision requires a transaction session');

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const filter = {
      cooperativeId,
      year,
      month,
      status: PERIOD_OPEN_STATUS,
    };
    const hasExpectedRevision = expectedRevision != null && Number.isFinite(Number(expectedRevision));
    if (hasExpectedRevision) {
      filter.allocationRevision = Number(expectedRevision);
    }
    const updated = await withSession(
      SettlementBatch.findOneAndUpdate(
        filter,
        { $inc: { allocationRevision: 1 } },
        { returnDocument: 'after', session }
      ),
      session
    );
    if (updated) return updated;

    const existing = await findPeriodBatch({ cooperativeId, year, month, session });
    if (existing) {
      if (isLockedBatchStatus(existing.status)) {
        throw new PeriodLockedError(
          `Accounting period ${year}-${String(month).padStart(2, '0')} is ${existing.status} and cannot accept allocation revisions.`,
          { status: existing.status }
        );
      }
      if (existing.status !== PERIOD_OPEN_STATUS) {
        const error = new Error(
          `Accounting period ${year}-${String(month).padStart(2, '0')} is ${existing.status}; only OPEN periods accept allocation revisions.`
        );
        error.code = 'PERIOD_NOT_OPEN';
        error.statusCode = 409;
        throw error;
      }
      if (hasExpectedRevision) {
        const error = new Error('Period allocation revision changed concurrently; retry with a fresh read.');
        error.code = 'PERIOD_REVISION_CONFLICT';
        error.statusCode = 409;
        throw error;
      }
      // OPEN row exists but the conditional update did not match (likely a
      // concurrent revision change without expectedRevision): retry once.
      continue;
    }

    await ensurePeriodGuard({ cooperativeId, year, month, bounds, session, userId });
  }

  const error = new Error('Unable to increment period allocation revision after bounded retries');
  error.code = 'PERIOD_REVISION_CONFLICT';
  error.statusCode = 409;
  throw error;
};

/**
 * Allocation revision increment used by the feed recovery subledger.
 * Allocability lasts until the settlement lock writes SETTLING to the same
 * guard row. All pre-lock lifecycle states remain allocatable; both this
 * update and the lock write the same SettlementBatch document, so MongoDB
 * serializes them (one transaction wins a write conflict and retries).
 */
const incrementAllocationRevisionPreLock = async ({
  cooperativeId,
  year,
  month,
  bounds = null,
  session = null,
  userId = null,
  expectedRevision = null,
} = {}) => {
  if (!session) {
    throw new Error('incrementAllocationRevisionPreLock requires a transaction session');
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const filter = {
      cooperativeId,
      year,
      month,
      status: { $in: PRE_LOCK_ALLOCATION_STATUSES },
    };
    const hasExpectedRevision = expectedRevision != null && Number.isFinite(Number(expectedRevision));
    if (hasExpectedRevision) filter.allocationRevision = Number(expectedRevision);
    const updated = await withSession(
      SettlementBatch.findOneAndUpdate(
        filter,
        { $inc: { allocationRevision: 1 } },
        { returnDocument: 'after', session }
      ),
      session
    );
    if (updated) return updated;

    const existing = await findPeriodBatch({ cooperativeId, year, month, session });
    if (existing) {
      if (isLockedBatchStatus(existing.status)) {
        throw new PeriodLockedError(
          `Accounting period ${year}-${String(month).padStart(2, '0')} is ${existing.status} and cannot accept allocation revisions.`,
          { status: existing.status }
        );
      }
      if (!isAllocatableBatchStatus(existing.status)) {
        const error = new Error(
          `Accounting period ${year}-${String(month).padStart(2, '0')} is ${existing.status}; only pre-lock periods accept allocation revisions.`
        );
        error.code = 'PERIOD_NOT_OPEN';
        error.statusCode = 409;
        error.batchStatus = existing.status;
        throw error;
      }
      if (hasExpectedRevision) {
        const error = new Error('Period allocation revision changed concurrently; retry with a fresh read.');
        error.code = 'PERIOD_REVISION_CONFLICT';
        error.statusCode = 409;
        throw error;
      }
      continue;
    }
    await ensurePeriodGuard({ cooperativeId, year, month, bounds, session, userId });
  }
  const error = new Error('Unable to increment period allocation revision after bounded retries');
  error.code = 'PERIOD_REVISION_CONFLICT';
  error.statusCode = 409;
  throw error;
};

/**
 * Atomically move an OPEN placeholder to the locked SETTLING state.
 * Rejects if already locked/changed so two lockers cannot both claim it.
 */
const lockOpenPeriodGuard = async ({
  cooperativeId,
  year,
  month,
  session = null,
  userId = null,
  lockedStatus = 'SETTLING',
} = {}) => {
  if (!session) throw new Error('lockOpenPeriodGuard requires a transaction session');
  const updated = await withSession(
    SettlementBatch.findOneAndUpdate(
      {
        cooperativeId,
        year,
        month,
        status: PERIOD_OPEN_STATUS,
      },
      {
        $set: {
          status: lockedStatus,
          ...(userId ? { settlingStartedBy: userId } : {}),
          settlingStartedAt: new Date(),
        },
      },
      { returnDocument: 'after', session }
    ),
    session
  );
  if (updated) return updated;

  const existing = await findPeriodBatch({ cooperativeId, year, month, session });
  if (existing && isLockedBatchStatus(existing.status)) {
    throw new PeriodLockedError(
      `Accounting period ${year}-${String(month).padStart(2, '0')} is already ${existing.status}.`,
      { status: existing.status }
    );
  }
  if (existing) {
    const error = new Error(
      `Accounting period ${year}-${String(month).padStart(2, '0')} is ${existing.status}, not OPEN.`
    );
    error.code = 'PERIOD_NOT_OPEN';
    error.statusCode = 409;
    throw error;
  }
  const error = new Error('Period guard does not exist; create the OPEN guard before locking.');
  error.code = 'PERIOD_GUARD_MISSING';
  error.statusCode = 409;
  throw error;
};

/**
 * Atomic settlement-batch lock transition. Accepts explicit fromStatuses so
 * the existing GENERATED/APPROVED lifecycle remains unchanged while OPEN
 * placeholders can be locked with the same primitive.
 */
const lockSettlementBatch = async ({
  batchId,
  cooperativeId,
  year = null,
  month = null,
  fromStatuses = ['OPEN'],
  toStatus = 'SETTLING',
  session = null,
  userId = null,
  extraSet = {},
  conflictMessage = 'Another process already locked or is settling this batch',
} = {}) => {
  const filter = { cooperativeId };
  if (batchId != null) filter._id = batchId;
  else {
    filter.year = year;
    filter.month = month;
  }
  filter.status = { $in: fromStatuses };
  const set = {
    status: toStatus,
    ...(userId ? { settlingStartedBy: userId } : {}),
    settlingStartedAt: new Date(),
    ...extraSet,
  };
  const updated = await withSession(
    SettlementBatch.findOneAndUpdate(
      filter,
      { $set: set },
      { returnDocument: 'after', ...(session ? { session } : {}) }
    ),
    session
  );
  if (updated) return updated;

  const lookup = { cooperativeId };
  if (batchId != null) lookup._id = batchId;
  else {
    lookup.year = year;
    lookup.month = month;
  }
  const current = await withSession(SettlementBatch.findOne(lookup), session);
  if (current && isLockedBatchStatus(current.status) && !fromStatuses.includes(current.status)) {
    throw new PeriodLockedError(
      `Accounting period is already ${current.status}.`,
      { status: current.status }
    );
  }
  const error = new Error(conflictMessage);
  error.code = 'PERIOD_LOCK_CONFLICT';
  error.statusCode = 409;
  throw error;
};

/**
 * Assert an accounting period is not locked. Preserves the existing service
 * contract (boolean true / PeriodLockedError) while sharing the guard statuses.
 */
const assertPeriodNotLocked = async ({ cooperativeId, year, month, session = null }) => {
  const locked = await withSession(
    SettlementBatch.findOne({
      cooperativeId,
      year,
      month,
      status: { $in: LOCKED_BATCH_STATUSES },
    }),
    session
  );
  if (locked) {
    throw new PeriodLockedError(
      `Accounting period ${year}-${String(month).padStart(2, '0')} is ${locked.status} and locked for this cooperative.`,
      { status: locked.status }
    );
  }
  return true;
};

module.exports = {
  PERIOD_OPEN_STATUS,
  PRE_LOCK_ALLOCATION_STATUSES,
  LOCKED_BATCH_STATUSES,
  PeriodLockedError,
  isLockedBatchStatus,
  isAllocatableBatchStatus,
  ensurePeriodGuard,
  createOrGetPeriodGuard: ensurePeriodGuard,
  incrementAllocationRevision,
  incrementAllocationRevisionPreLock,
  lockOpenPeriodGuard,
  lockSettlementBatch,
  transitionPeriodToLocked: lockOpenPeriodGuard,
  assertPeriodNotLocked,
};
