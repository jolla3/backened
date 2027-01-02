// services/settlementService.js
//
// V2 settlement engine.
//
// Live wallet (Ledger, wallet types only) is independent from settlement
// entitlement. For each calendar milk month in Africa/Nairobi:
//   E = openingDebtCarry(-prior D) + milkEarnings - feedRecovery - otherDeductions
//   S = max(E, 0)   -> one wallet SETTLEMENT transfer -S at lock, liability +S
//   D = max(-E, 0)  -> positive debt carried into the next settlement
//
// Feed recovery is driven exclusively by FeedRecoveryAllocation PLANNED rows
// claimed once at settlement lock. Payment reservations and noncash liability
// adjustments mutate only Settlement cash/liability counters, never the wallet.
const crypto = require('crypto');
const mongoose = require('mongoose');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const Settlement = require('../models/settlement');
const SettlementBatch = require('../models/SettlementBatch');
const Payment = require('../models/payment');
const Cooperative = require('../models/cooperative');
const AuditLog = require('../models/auditLog');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const logger = require('../utils/logger');
const { serializeErrorForLog } = require('../utils/logRedaction');
const {
  WALLET_TYPES,
  MILK_EARNING_TYPES,
  OTHER_DEDUCTION_TYPES,
} = require('../models/ledgerTypes');
const { postWalletMovements, runWalletTransaction } = require('../utils/walletLedger');
const {
  assertPeriodNotLocked,
  ensurePeriodGuard,
  PeriodLockedError,
} = require('../utils/settlementPeriodGuard');
const {
  round2,
  money,
  amountsMatch,
  createFarmerBalanceSnapshot,
  getPeriodBounds,
  getNairobiYearMonth,
  isPeriodClosed,
  computeSettlementEntitlement,
  computeOutstandingLiability,
} = require('./settlementMath');
const {
  claimPlannedAllocations,
  loadPlannedAllocationsByFarmer,
} = require('./feedAccountingService');
const { getKenyaDateString } = require('../utils/dateUtils');

const SETTLEMENT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SETTLEMENT_CODE_LENGTH = 12;
const SETTLEMENT_NUMBER_MAX_ATTEMPTS = 8;

const TX_OPTS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

const SETTLEMENT_PENDING_STATUSES = ['GENERATED', 'MISMATCH', 'OVERRIDE_REQUESTED'];
const SETTLEMENT_LOCKABLE_BATCH_STATUSES = ['GENERATED', 'APPROVED', 'PARTIALLY_SETTLED'];
const SETTLEMENT_RESUMABLE_BATCH_STATUSES = ['SETTLING', 'PARTIALLY_SETTLED'];

const settlementTxContext = ({
  operation,
  phase,
  batchId = null,
  cooperativeId = null,
  userId = null,
  correlationId = null,
  settlementId = null,
  farmerId = null,
}) => ({
  operation,
  phase,
  correlationId: correlationId || null,
  ...(batchId != null ? { batchId: String(batchId) } : {}),
  ...(cooperativeId != null ? { cooperativeId: String(cooperativeId) } : {}),
  ...(userId != null ? { userId: String(userId) } : {}),
  ...(settlementId != null ? { settlementId: String(settlementId) } : {}),
  ...(farmerId != null ? { farmerId: String(farmerId) } : {}),
});

const annotateSettlementError = (error, context) => {
  if (!error || typeof error !== 'object') return error;
  try {
    error.settlementContext = {
      ...(error.settlementContext || {}),
      ...context,
    };
  } catch {
    // best-effort diagnostics; never replace the original error
  }
  return error;
};

const makeServiceError = (message, code, statusCode = 409, extra = {}) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
};

const retryableConflict = (message = 'Concurrent accounting write; retry with fresh state.') =>
  makeServiceError(message, 'WRITE_CONFLICT', 409);

// ─── Tenant ──────────────────────────────────────────────────
const requireCooperativeId = (cooperativeId, label = 'cooperativeId') => {
  if (!cooperativeId) throw makeServiceError(`${label} is required`, 'INVALID_TENANT', 400);
  if (!mongoose.Types.ObjectId.isValid(cooperativeId)) {
    throw makeServiceError(`Invalid ${label}`, 'INVALID_TENANT', 400);
  }
  return new mongoose.Types.ObjectId(cooperativeId);
};

const sameCoop = (a, b) => String(a) === String(b);

const assertBatchBelongsToCoop = (batch, cooperativeId) => {
  if (!batch) throw makeServiceError('Batch not found', 'NOT_FOUND', 404);
  if (!sameCoop(batch.cooperativeId, cooperativeId)) {
    throw makeServiceError('Batch does not belong to this cooperative', 'TENANT_MISMATCH', 403);
  }
};

const assertSettlementBelongsToCoop = (settlement, cooperativeId) => {
  if (!settlement) throw makeServiceError('Settlement not found', 'NOT_FOUND', 404);
  if (!sameCoop(settlement.cooperativeId, cooperativeId)) {
    throw makeServiceError('Settlement does not belong to this cooperative', 'TENANT_MISMATCH', 403);
  }
};

// ─── Settlement numbers (crypto) ─────────────────────────────
const randomSettlementCode = (length = SETTLEMENT_CODE_LENGTH) => {
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += SETTLEMENT_ALPHABET[crypto.randomInt(0, SETTLEMENT_ALPHABET.length)];
  }
  return code;
};

const generateSettlementNumber = async (
  cooperativeId,
  session,
  maxAttempts = SETTLEMENT_NUMBER_MAX_ATTEMPTS
) => {
  const coopId = requireCooperativeId(cooperativeId);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const candidate = `SET-${randomSettlementCode()}`;
    let query = Settlement.exists({
      cooperativeId: coopId,
      settlementNumber: candidate,
    });
    if (session && query && typeof query.session === 'function') {
      query = query.session(session);
    }
    if (!(await query)) return candidate;
  }
  throw new Error('Unable to generate unique settlement number after retries');
};

const allocateSettlementNumbers = async (cooperativeId, count, session) => {
  if (count <= 0) return [];
  const numbers = [];
  const seen = new Set();
  for (let i = 0; i < count; i += 1) {
    let n;
    let attempts = 0;
    do {
      n = await generateSettlementNumber(cooperativeId, session);
      attempts += 1;
      if (attempts > SETTLEMENT_NUMBER_MAX_ATTEMPTS * 3) {
        throw new Error('Unable to allocate unique settlement numbers');
      }
    } while (seen.has(n));
    seen.add(n);
    numbers.push(n);
  }
  return numbers;
};

// ─── Period lock ─────────────────────────────────────────────
const assertPeriodOpen = async (cooperativeId, timestamp, session = null) => {
  const coopId = requireCooperativeId(cooperativeId);
  const ts = timestamp instanceof Date ? timestamp : new Date(timestamp);
  const { year, month } = getNairobiYearMonth(ts);
  return assertPeriodNotLocked({ cooperativeId: coopId, year, month, session });
};

const incrementFarmerBalance = async () => {
  const error = new Error(
    'Unsafe $inc wallet projection writes are disabled; post a signed Ledger movement through utils/walletLedger.postWalletMovements.'
  );
  error.code = 'UNSAFE_WALLET_WRITE_DISABLED';
  error.statusCode = 409;
  throw error;
};

const getOpeningBalanceFromAmounts = async (cooperativeId, farmerId, periodStart, session) => {
  const coopId = requireCooperativeId(cooperativeId);
  const [row] = await Ledger.aggregate([
    {
      $match: {
        cooperativeId: coopId,
        farmerId: new mongoose.Types.ObjectId(farmerId),
        type: { $in: WALLET_TYPES },
        timestamp: { $lt: periodStart },
      },
    },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]).session(session);
  return round2(row?.total || 0);
};

// ─── V2 milk-month calculation ───────────────────────────────
const buildV2PeriodFromTypes = (types = {}) => {
  const grossMilkLitres = Number(types.MILK_CREDIT?.litres) || 0;
  const grossMilkEarnings = round2(Number(types.MILK_CREDIT?.total) || 0);
  const bonuses = round2(Number(types.BONUS?.total) || 0);
  const adjustments = round2(
    (Number(types.MANUAL_ADJUSTMENT?.total) || 0) +
      (Number(types.REVERSAL?.total) || 0)
  );
  const milkEarnings = round2(grossMilkEarnings + bonuses + adjustments);

  const otherDeductionEntries = [];
  let otherDeductions = 0;
  for (const type of OTHER_DEDUCTION_TYPES) {
    const amt = Number(types[type]?.total) || 0;
    if (Math.abs(amt) > 0.0001) {
      const magnitude = round2(Math.abs(amt));
      otherDeductions = round2(otherDeductions + magnitude);
      otherDeductionEntries.push({
        type,
        amount: magnitude,
        description: `${type.replace(/_/g, ' ')} for the period`,
      });
    }
  }
  const hadActivity =
    grossMilkEarnings !== 0 ||
    bonuses !== 0 ||
    adjustments !== 0 ||
    otherDeductions !== 0 ||
    grossMilkLitres !== 0;

  return {
    grossMilkLitres,
    grossMilkEarnings,
    bonuses,
    adjustments,
    milkEarnings,
    otherDeductions,
    otherDeductionEntries,
    periodNet: round2(milkEarnings - otherDeductions),
    hadActivity,
  };
};

/**
 * V2 milk-month totals use the original Nairobi business date where present,
 * with a timestamp fallback for legacy rows. Feed ledger rows and SETTLEMENT
 * transfers are excluded: feed recovery is driven exclusively by allocation
 * records and settlement transfers are wallet reclassifications.
 */
const loadPeriodTotalsByFarmer = async (
  cooperativeId,
  farmerIds,
  periodStart,
  nextPeriodStart,
  session
) => {
  const coopId = requireCooperativeId(cooperativeId);
  if (!farmerIds || farmerIds.length === 0) return new Map();
  const businessStart = getKenyaDateString(periodStart);
  const businessEnd = getKenyaDateString(nextPeriodStart);
  const perTypeAgg = await Ledger.aggregate([
    {
      $match: {
        cooperativeId: coopId,
        farmerId: { $in: farmerIds },
        type: { $in: [...MILK_EARNING_TYPES, ...OTHER_DEDUCTION_TYPES] },
        $or: [
          { businessDate: { $gte: businessStart, $lt: businessEnd } },
          {
            businessDate: { $exists: false },
            timestamp: { $gte: periodStart, $lt: nextPeriodStart },
          },
        ],
      },
    },
    {
      $group: {
        _id: { farmerId: '$farmerId', type: '$type' },
        total: { $sum: '$amount' },
        litres: { $sum: { $ifNull: ['$metadata.litres', 0] } },
      },
    },
  ]).session(session);

  const byFarmer = new Map();
  for (const row of perTypeAgg) {
    const idStr = row._id.farmerId.toString();
    if (!byFarmer.has(idStr)) byFarmer.set(idStr, {});
    byFarmer.get(idStr)[row._id.type] = {
      total: row.total || 0,
      litres: row.litres || 0,
    };
  }
  return byFarmer;
};

const loadPriorDebtCarries = async ({ cooperativeId, farmerIds, periodStart, session }) => {
  if (!farmerIds || farmerIds.length === 0) return new Map();
  const rows = await Settlement.find({
    cooperativeId,
    farmerId: { $in: farmerIds },
    status: 'SETTLED',
    accountingVersion: 2,
    periodStart: { $lt: periodStart },
  })
    .sort({ periodStart: 1, _id: 1 })
    .select('farmerId debtCarry periodStart _id')
    .session(session)
    .lean();
  const latest = new Map();
  for (const row of rows) {
    latest.set(String(row.farmerId), row);
  }
  return latest;
};

const getPriorDebtCarry = async ({ cooperativeId, farmerId, periodStart, session }) => {
  const prior = await Settlement.findOne({
    cooperativeId,
    farmerId,
    status: 'SETTLED',
    accountingVersion: 2,
    periodStart: { $lt: periodStart },
  })
    .sort({ periodStart: -1, _id: -1 })
    .select('debtCarry periodStart _id')
    .session(session)
    .lean();
  if (!prior) return { debtCarry: 0, settlementId: null };
  return {
    debtCarry: round2(Number(prior.debtCarry) || 0),
    settlementId: prior._id,
  };
};

const buildEntitlementDraft = ({
  period,
  priorDebtCarry = 0,
  feedRecovery = 0,
  deferredFeedRecovery = 0,
  appliedAllocationIds = [],
}) => {
  const openingDebtCarryRaw = priorDebtCarry > 0 ? -priorDebtCarry : 0;
  const entitlement = computeSettlementEntitlement({
    openingDebtCarry: openingDebtCarryRaw,
    milkEarnings: period.milkEarnings,
    feedRecovery,
    otherDeductions: period.otherDeductions,
  });
  const hadActivity =
    period.hadActivity ||
    Math.abs(feedRecovery) > 0.0001 ||
    openingDebtCarryRaw < -0.0001;
  return {
    entitlement,
    openingDebtCarry: entitlement.openingDebtCarry,
    feedRecovery: entitlement.feedRecovery,
    deferredFeedRecovery: round2(Math.max(0, Number(deferredFeedRecovery) || 0)),
    appliedAllocationIds,
    hadActivity,
  };
};

const computeFarmerV2Draft = async ({
  cooperativeId,
  farmerId,
  year,
  month,
  session,
  feedRecoveryOverride = null,
  deferredFeedRecoveryOverride = null,
  allocationIdsOverride = null,
}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const bounds = getPeriodBounds(year, month);
  const byFarmer = await loadPeriodTotalsByFarmer(
    coopId,
    [farmerId],
    bounds.periodStart,
    bounds.nextPeriodStart,
    session
  );
  const types = byFarmer.get(farmerId.toString()) || {};
  const period = buildV2PeriodFromTypes(types);

  let feedRecovery = 0;
  let deferredFeedRecovery = 0;
  let appliedAllocationIds = [];
  if (feedRecoveryOverride != null) {
    feedRecovery = round2(feedRecoveryOverride);
    deferredFeedRecovery = round2(Math.max(0, Number(deferredFeedRecoveryOverride) || 0));
    appliedAllocationIds = allocationIdsOverride || [];
  } else {
    const planned = await loadPlannedAllocationsByFarmer({
      cooperativeId: coopId,
      farmerIds: [farmerId],
      year,
      month,
      session,
    });
    const entry = planned.get(farmerId.toString());
    feedRecovery = round2(entry?.totalDelta || 0);
    deferredFeedRecovery = round2(Math.max(0, Number(entry?.deferredRecovery) || 0));
    appliedAllocationIds = (entry?.allocations || []).map((a) => a._id);
  }

  const prior = await getPriorDebtCarry({
    cooperativeId: coopId,
    farmerId,
    periodStart: bounds.periodStart,
    session,
  });
  const built = buildEntitlementDraft({
    period,
    priorDebtCarry: prior.debtCarry,
    feedRecovery,
    deferredFeedRecovery,
    appliedAllocationIds,
  });
  return {
    bounds,
    period,
    ...built,
    priorSettlementId: prior.settlementId,
  };
};

const buildV2LegacyFields = (draft) => {
  const { period, entitlement } = draft;
  const deductions = [...period.otherDeductionEntries];
  if (Math.abs(entitlement.feedRecovery) > 0.0001) {
    deductions.push({
      type: 'FEED',
      amount: entitlement.feedRecovery,
      description: entitlement.feedRecovery >= 0
        ? 'Feed recovery allocated for the period'
        : 'Feed recovery credit allocated for the period',
    });
  }
  return {
    grossMilkLitres: period.grossMilkLitres,
    grossMilkEarnings: period.grossMilkEarnings,
    deductions,
    totalDeductions: round2(period.otherDeductions + entitlement.feedRecovery),
    bonuses: period.bonuses,
    adjustments: period.adjustments,
    openingBalance: entitlement.openingDebtCarry,
    periodNet: entitlement.settlementEntitlement,
    netPayable: entitlement.settlementEntitlement,
    closingBalance: entitlement.settlementEntitlement,
    netPosition: entitlement.settlementEntitlement,
    amountPayable: entitlement.settlementAmount,
    amountOwedToCoop: entitlement.debtCarry,
    payableToFarmer: entitlement.settlementAmount,
    amountOwedByFarmer: entitlement.debtCarry,
    totalPayable: entitlement.settlementAmount,
    closingOutstandingBalance: entitlement.debtCarry,
    accountingVersion: 2,
    openingDebtCarry: entitlement.openingDebtCarry,
    milkEarnings: entitlement.milkEarnings,
    feedRecovery: entitlement.feedRecovery,
    otherDeductions: entitlement.otherDeductions,
    settlementEntitlement: entitlement.settlementEntitlement,
    settlementAmount: entitlement.settlementAmount,
    deferredFeedRecovery: round2(Math.max(0, Number(draft.deferredFeedRecovery) || 0)),
    debtCarry: entitlement.debtCarry,
    appliedAllocationIds: draft.appliedAllocationIds || [],
    lockedAt: null,
    amountPaid: 0,
    pendingReserved: 0,
    writtenOffNet: 0,
    paymentStatus: 'UNPAID',
  };
};

const recomputeFarmerPeriodPosition = async (
  cooperativeId,
  farmerId,
  periodStart,
  nextPeriodStart,
  session
) => {
  const ym = getNairobiYearMonth(periodStart);
  const draft = await computeFarmerV2Draft({
    cooperativeId,
    farmerId,
    year: ym.year,
    month: ym.month,
    session,
  });
  const entitlement = draft.entitlement;
  const position = {
    openingBalance: entitlement.openingDebtCarry,
    periodNet: entitlement.settlementEntitlement,
    closingBalance: entitlement.settlementEntitlement,
    netPosition: entitlement.settlementEntitlement,
    amountPayable: entitlement.settlementAmount,
    amountOwedToCoop: entitlement.debtCarry,
    payableToFarmer: entitlement.settlementAmount,
    amountOwedByFarmer: entitlement.debtCarry,
    ...draft,
  };
  const period = {
    ...draft.period,
    periodNet: entitlement.settlementEntitlement,
    netPayable: entitlement.settlementEntitlement,
    deductions: [
      ...draft.period.otherDeductionEntries,
      ...(Math.abs(entitlement.feedRecovery) > 0.0001
        ? [{
            type: 'FEED',
            amount: entitlement.feedRecovery,
            description: 'Feed recovery allocated for the period',
          }]
        : []),
    ],
    totalDeductions: round2(draft.period.otherDeductions + entitlement.feedRecovery),
  };
  return { period, position, entitlement, draft };
};

const getOrCreateBatch = async (cooperativeId, year, month, bounds, userId, session) => {
  const coopId = requireCooperativeId(cooperativeId);
  await ensurePeriodGuard({
    cooperativeId: coopId,
    year,
    month,
    bounds,
    session,
    userId,
  });
  const batch = await SettlementBatch.findOne({
    cooperativeId: coopId,
    year,
    month,
  }).session(session);
  if (!batch) throw new Error(`Unable to load settlement batch for ${year}-${month}`);
  return batch;
};

const createAuditLog = async (userId, action, metadata, ip, session = null) => {
  if (!AuditLog) return;
  const doc = {
    userId,
    action,
    metadata,
    ipAddress: ip,
    timestamp: new Date(),
  };
  try {
    if (typeof AuditLog.create === 'function') {
      await AuditLog.create([doc], session ? { session } : {});
    } else {
      const auditDoc = new AuditLog(doc);
      if (session) await auditDoc.save({ session });
      else await auditDoc.save();
    }
  } catch (error) {
    // A transactional audit row is part of the accounting write. Never swallow
    // its failure or the business mutation could commit without a trail.
    logger.error('Audit log write failed', {
      action,
      correlationId: metadata?.correlationId || null,
      batchId: metadata?.batchId != null ? String(metadata.batchId) : null,
      settlementId: metadata?.settlementId != null ? String(metadata.settlementId) : null,
      cooperativeId: metadata?.cooperativeId != null ? String(metadata.cooperativeId) : null,
      error: serializeErrorForLog(error),
    });
    throw error;
  }
};

const buildSettlementDoc = ({
  cooperativeId,
  batchId,
  farmer,
  bounds,
  year,
  month,
  draft,
  settlementNumber,
  userId,
  generationAt,
}) => {
  const legacy = buildV2LegacyFields(draft);
  return {
    cooperativeId,
    batchId,
    farmerId: farmer._id,
    farmerSnapshot: {
      name: farmer.name,
      code: farmer.farmer_code,
      phone: farmer.phone,
      zone: farmer.zoneName || farmer.zoneId?.toString(),
    },
    periodStart: bounds.periodStart,
    periodEnd: bounds.periodEnd,
    nextPeriodStart: bounds.nextPeriodStart,
    year,
    month,
    settlementNumber,
    ...legacy,
    status: 'GENERATED',
    generatedBy: userId,
    generationAt,
    generationBalance: 0,
    notes: `V2 settlement ${bounds.yearMonth} (${bounds.periodStartYmd} → feed-end ${bounds.nextPeriodStartYmd} exclusive)`,
  };
};

// ─── Generate ────────────────────────────────────────────────
const generateSettlements = async (cooperativeId, year, month, userId, ip = null, options = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const y = Number(year);
  const m = Number(month);
  const correlationId = options?.correlationId || null;
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
    throw makeServiceError('A valid year and month are required', 'INVALID_PERIOD', 400);
  }

  try {
    return await runWalletTransaction(async (session) => {
      const cooperative = await Cooperative.findById(coopId).session(session);
      if (!cooperative) throw makeServiceError('Cooperative not found', 'NOT_FOUND', 404);

      const bounds = getPeriodBounds(y, m);
      const existingBatch = await getOrCreateBatch(coopId, y, m, bounds, userId, session);
      assertBatchBelongsToCoop(existingBatch, coopId);

      if (['SETTLING', 'PARTIALLY_SETTLED', 'SETTLED', 'CLOSED'].includes(existingBatch.status)) {
        throw makeServiceError(
          `Settlements for ${y}-${String(m).padStart(2, '0')} are already ${existingBatch.status}`,
          'PERIOD_LOCKED',
          409
        );
      }

      if (existingBatch.status === 'GENERATED') {
        const settlements = await Settlement.find({
          batchId: existingBatch._id,
          cooperativeId: coopId,
        }).session(session);
        return {
          success: true,
          batch: existingBatch,
          settlements,
          count: settlements.length,
          idempotentReplay: true,
        };
      }

      if (!['OPEN', 'GENERATING', 'FAILED', 'CANCELLED'].includes(existingBatch.status)) {
        throw makeServiceError(
          `Batch is ${existingBatch.status} and cannot be regenerated`,
          'BATCH_STATE_CONFLICT',
          409
        );
      }

      const batch = await SettlementBatch.findOneAndUpdate(
        {
          _id: existingBatch._id,
          cooperativeId: coopId,
          status: { $in: ['OPEN', 'GENERATING', 'FAILED', 'CANCELLED'] },
          generationLockedAt: null,
        },
        {
          $set: {
            status: 'GENERATING',
            generationLockedAt: new Date(),
            generationLockedBy: userId,
          },
        },
        { returnDocument: 'after', session }
      );
      if (!batch) {
        throw makeServiceError(
          `Settlement generation for ${y}-${m} is already in progress or the period is locked`,
          'PERIOD_LOCK_CONFLICT',
          409
        );
      }

      await Settlement.deleteMany({ batchId: batch._id, cooperativeId: coopId }).session(session);

      const farmers = await Farmer.find({ cooperativeId: coopId, isActive: true })
        .select('_id name farmer_code phone zoneId zoneName')
        .session(session);

      if (!farmers.length) {
        batch.status = 'CANCELLED';
        await batch.save({ session });
        return { success: false, message: 'No active farmers found', batch, settlements: [], count: 0 };
      }

      const farmerIds = farmers.map((f) => f._id);
      const [byFarmer, plannedByFarmer, priorByFarmer] = await Promise.all([
        loadPeriodTotalsByFarmer(coopId, farmerIds, bounds.periodStart, bounds.nextPeriodStart, session),
        loadPlannedAllocationsByFarmer({
          cooperativeId: coopId,
          farmerIds,
          year: y,
          month: m,
          session,
        }),
        loadPriorDebtCarries({
          cooperativeId: coopId,
          farmerIds,
          periodStart: bounds.periodStart,
          session,
        }),
      ]);

      const generationAt = new Date();
      const docs = [];
      const summary = {
        totalGrossMilkLitres: 0,
        totalGrossMilkEarnings: 0,
        totalDeductions: 0,
        totalBonuses: 0,
        totalOpeningBalance: 0,
        totalNetPayable: 0,
        totalPayableToFarmers: 0,
        totalOwedByFarmers: 0,
        totalSettlementAmount: 0,
        totalDebtCarry: 0,
        highest: 0,
        lowest: Infinity,
        totalSkipped: 0,
      };

      for (const farmer of farmers) {
        const idStr = farmer._id.toString();
        const types = byFarmer.get(idStr) || {};
        const period = buildV2PeriodFromTypes(types);
        const planned = plannedByFarmer.get(idStr);
        const feedRecovery = round2(planned?.totalDelta || 0);
        const deferredFeedRecovery = round2(Math.max(0, Number(planned?.deferredRecovery) || 0));
        const appliedAllocationIds = (planned?.allocations || []).map((a) => a._id);
        const priorDebtCarry = round2(priorByFarmer.get(idStr)?.debtCarry || 0);
        const built = buildEntitlementDraft({
          period,
          priorDebtCarry,
          feedRecovery,
          deferredFeedRecovery,
          appliedAllocationIds,
        });
        if (!built.hadActivity) {
          summary.totalSkipped += 1;
          continue;
        }
        const draft = { period, ...built };
        const legacy = buildV2LegacyFields(draft);
        docs.push({
          cooperativeId: coopId,
          batchId: batch._id,
          farmerId: farmer._id,
          farmerSnapshot: {
            name: farmer.name,
            code: farmer.farmer_code,
            phone: farmer.phone,
            zone: farmer.zoneName || farmer.zoneId?.toString(),
          },
          periodStart: bounds.periodStart,
          periodEnd: bounds.periodEnd,
          nextPeriodStart: bounds.nextPeriodStart,
          year: y,
          month: m,
          ...legacy,
          status: 'GENERATED',
          generatedBy: userId,
          generationAt,
          notes: `V2 settlement ${bounds.yearMonth} (${bounds.periodStartYmd} → ${bounds.nextPeriodStartYmd} exclusive)`,
        });

        summary.totalGrossMilkLitres = round2(summary.totalGrossMilkLitres + period.grossMilkLitres);
        summary.totalGrossMilkEarnings = round2(
          summary.totalGrossMilkEarnings + period.grossMilkEarnings
        );
        summary.totalDeductions = round2(
          summary.totalDeductions + legacy.totalDeductions
        );
        summary.totalBonuses = round2(summary.totalBonuses + period.bonuses);
        summary.totalOpeningBalance = round2(
          summary.totalOpeningBalance + draft.openingDebtCarry
        );
        summary.totalNetPayable = round2(
          summary.totalNetPayable + draft.entitlement.settlementEntitlement
        );
        summary.totalPayableToFarmers = round2(
          summary.totalPayableToFarmers + draft.entitlement.settlementAmount
        );
        summary.totalSettlementAmount = round2(
          summary.totalSettlementAmount + draft.entitlement.settlementAmount
        );
        summary.totalOwedByFarmers = round2(
          summary.totalOwedByFarmers + draft.entitlement.debtCarry
        );
        summary.totalDebtCarry = summary.totalOwedByFarmers;
        if (draft.entitlement.settlementAmount > summary.highest) {
          summary.highest = draft.entitlement.settlementAmount;
        }
        if (draft.entitlement.settlementAmount < summary.lowest) {
          summary.lowest = draft.entitlement.settlementAmount;
        }
      }

      const numbers = await allocateSettlementNumbers(coopId, docs.length, session);
      docs.forEach((doc, idx) => {
        doc.settlementNumber = numbers[idx];
      });

      let settlements = [];
      if (docs.length) {
        try {
          settlements = await Settlement.insertMany(docs, { session, ordered: true });
        } catch (err) {
          if (err.code === 11000) {
            throw retryableConflict(
              'Settlement number collision on insert; retry generation.'
            );
          }
          throw err;
        }
      }

      batch.status = 'GENERATED';
      batch.generationLockedAt = null;
      batch.totalFarmers = settlements.length;
      batch.totalSkippedFarmers = summary.totalSkipped;
      batch.totalGrossMilkLitres = summary.totalGrossMilkLitres;
      batch.totalGrossMilkEarnings = summary.totalGrossMilkEarnings;
      batch.totalDeductions = summary.totalDeductions;
      batch.totalBonuses = summary.totalBonuses;
      batch.totalOpeningBalance = summary.totalOpeningBalance;
      batch.totalNetPayable = summary.totalNetPayable;
      batch.totalPayableToFarmers = summary.totalPayableToFarmers;
      batch.totalOwedByFarmers = summary.totalOwedByFarmers;
      batch.totalPayable = summary.totalPayableToFarmers;
      batch.averageMilkRatePerLitre =
        summary.totalGrossMilkLitres > 0
          ? summary.totalGrossMilkEarnings / summary.totalGrossMilkLitres
          : 0;
      batch.highestSettlement = summary.highest || 0;
      batch.lowestSettlement = summary.lowest === Infinity ? 0 : summary.lowest;
      batch.generatedAt = generationAt;
      await batch.save({ session });

      await createAuditLog(
        userId,
        'SETTLEMENT_GENERATED',
        {
          cooperativeId: coopId,
          year: y,
          month: m,
          count: settlements.length,
          skipped: summary.totalSkipped,
          totalPayableToFarmers: summary.totalPayableToFarmers,
          totalOwedByFarmers: summary.totalOwedByFarmers,
          accountingVersion: 2,
          correlationId: correlationId || null,
        },
        ip,
        session
      );

      return { success: true, batch, settlements, count: settlements.length, summary };
    }, {
      maxAttempts: 3,
      txOptions: TX_OPTS,
      context: settlementTxContext({
        operation: 'generateSettlements',
        phase: 'generate',
        cooperativeId: coopId,
        userId,
        correlationId,
      }),
    });
  } catch (error) {
    annotateSettlementError(error, {
      operation: 'generateSettlements',
      phase: 'generate',
      cooperativeId: String(coopId),
      userId: userId != null ? String(userId) : null,
      correlationId,
    });
    logger.error('Generate settlements error', {
      cooperativeId: String(coopId),
      correlationId,
      error: serializeErrorForLog(error),
    });
    throw error;
  }
};

// ─── Approve ─────────────────────────────────────────────────
const approveBatch = async (batchId, userId, cooperativeId, ip = null, options = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const correlationId = options?.correlationId || null;
  return runWalletTransaction(async (session) => {
    const batch = await SettlementBatch.findOne({
      _id: batchId,
      cooperativeId: coopId,
    }).session(session);
    assertBatchBelongsToCoop(batch, coopId);
    if (batch.status !== 'GENERATED') {
      throw makeServiceError(
        `Batch is ${batch.status}, cannot approve`,
        'BATCH_STATE_CONFLICT',
        409
      );
    }

    const approved = await SettlementBatch.findOneAndUpdate(
      { _id: batch._id, cooperativeId: coopId, status: 'GENERATED' },
      {
        $set: {
          status: 'APPROVED',
          approvedBy: userId,
          approvedAt: new Date(),
        },
      },
      { returnDocument: 'after', session }
    );
    if (!approved) {
      throw retryableConflict('Batch changed concurrently; retry approval.');
    }

    await createAuditLog(
      userId,
      'SETTLEMENT_BATCH_APPROVED',
      {
        batchId: batch._id,
        cooperativeId: coopId,
        year: batch.year,
        month: batch.month,
        totalPayableToFarmers: batch.totalPayableToFarmers ?? batch.totalPayable,
        correlationId: correlationId || null,
      },
      ip,
      session
    );

    return { success: true, batch: approved };
  }, {
    maxAttempts: 3,
    txOptions: TX_OPTS,
    context: settlementTxContext({
      operation: 'approveBatch',
      phase: 'approve',
      batchId,
      cooperativeId: coopId,
      userId,
      correlationId,
    }),
  });
};

// ─── Settle / lock ───────────────────────────────────────────
const buildSettlementReplayResult = (batch, settlements) => ({
  success: true,
  batch,
  settlements,
  settledCount: settlements.filter((s) => s.status === 'SETTLED').length,
  mismatchCount: settlements.filter((s) => s.status === 'MISMATCH').length,
  totalPayableToFarmers: round2(
    settlements
      .filter((s) => s.status === 'SETTLED')
      .reduce((sum, s) => sum + Number(s.settlementAmount || 0), 0)
  ),
  totalOwedByFarmers: round2(
    settlements
      .filter((s) => s.status === 'SETTLED')
      .reduce((sum, s) => sum + Number(s.debtCarry || 0), 0)
  ),
  idempotentReplay: true,
});

// Ensure a settlement exists for any farmer with a planned allocation added
// after generation but before the batch lock. Runs in the same short lock
// transaction that writes SETTLING, so allocations and the lock serialize on
// the shared SettlementBatch guard row.
const ensureSettlementsForPlannedAllocations = async ({
  batch,
  cooperativeId,
  userId,
  session,
}) => {
  const coopId = cooperativeId;
  const existingForBatch = await Settlement.find({
    batchId: batch._id,
    cooperativeId: coopId,
  }).session(session).lean();
  const existingFarmerIds = new Set(existingForBatch.map((s) => String(s.farmerId)));
  const plannedAllocations = await FeedRecoveryAllocation.find({
    cooperativeId: coopId,
    year: batch.year,
    month: batch.month,
    status: 'PLANNED',
  })
    .select('farmerId')
    .session(session)
    .lean();
  const missingFarmerIds = [
    ...new Set(
      plannedAllocations
        .map((a) => String(a.farmerId))
        .filter((id) => !existingFarmerIds.has(id))
    ),
  ];
  if (missingFarmerIds.length === 0) return 0;

  const bounds = getPeriodBounds(batch.year, batch.month);
  const farmers = await Farmer.find({
    _id: { $in: missingFarmerIds },
    cooperativeId: coopId,
  }).session(session);
  if (farmers.length === 0) return 0;
  const numbers = await allocateSettlementNumbers(coopId, farmers.length, session);
  const docs = [];
  for (let i = 0; i < farmers.length; i += 1) {
    const farmer = farmers[i];
    const draft = await computeFarmerV2Draft({
      cooperativeId: coopId,
      farmerId: farmer._id,
      year: batch.year,
      month: batch.month,
      session,
    });
    docs.push(
      buildSettlementDoc({
        cooperativeId: coopId,
        batchId: batch._id,
        farmer,
        bounds,
        year: batch.year,
        month: batch.month,
        draft,
        settlementNumber: numbers[i],
        userId,
        generationAt: new Date(),
      })
    );
  }
  if (docs.length > 0) {
    try {
      await Settlement.insertMany(docs, { session, ordered: true });
    } catch (error) {
      if (error && error.code === 11000) {
        throw retryableConflict('Settlement row inserted concurrently during lock; retry.');
      }
      throw error;
    }
  }
  return docs.length;
};

// One farmer's settlement lock is atomic in its own short transaction:
// allocation claims, SETTLEMENT journal row, Farmer projection and Settlement
// transition commit or roll back together. Concurrent duplicate workers or
// wallet writers only contend on this farmer and retry with fresh state.
const settleSingleSettlement = async ({
  settlementId,
  batchId,
  cooperativeId,
  userId,
  session,
}) => {
  const coopId = cooperativeId;
  const settlement = await Settlement.findOne({
    _id: settlementId,
    cooperativeId: coopId,
  }).session(session);
  assertSettlementBelongsToCoop(settlement, coopId);
  if (!SETTLEMENT_PENDING_STATUSES.includes(settlement.status)) {
    return {
      outcome: 'already_resolved',
      status: settlement.status,
      settlementId: settlement._id,
    };
  }
  if (String(settlement.batchId) !== String(batchId)) {
    throw retryableConflict('Settlement batch changed concurrently; retry.');
  }

  const farmer = await Farmer.findOne({
    _id: settlement.farmerId,
    cooperativeId: coopId,
  })
    .select('_id currentBalance lastLedgerId lastPostingSeq')
    .session(session);
  if (!farmer) throw makeServiceError(`Farmer ${settlement.farmerId} not found`, 'NOT_FOUND', 404);

  const balanceSnapshot = createFarmerBalanceSnapshot(farmer.currentBalance);
  const farmerCurrentBalance = balanceSnapshot.roundedBalance;
  const lastLedger = await Ledger.findOne({
    cooperativeId: coopId,
    farmerId: settlement.farmerId,
    type: { $in: WALLET_TYPES },
  })
    .sort({ postingSeq: -1, timestamp: -1, _id: -1 })
    .select('runningBalance')
    .session(session)
    .lean();
  const liveLedgerBalance = lastLedger ? round2(lastLedger.runningBalance) : 0;

  if (!amountsMatch(farmerCurrentBalance, liveLedgerBalance)) {
    // Wallet projection mismatch is an explicit reconciliation hold: do
    // not claim recovery allocations or create liability for this row.
    const diff = round2(liveLedgerBalance - farmerCurrentBalance);
    const safeDraft = await computeFarmerV2Draft({
      cooperativeId: coopId,
      farmerId: settlement.farmerId,
      year: settlement.year,
      month: settlement.month,
      session,
    });
    const mismatchLegacy = buildV2LegacyFields(safeDraft);
    const updated = await Settlement.findOneAndUpdate(
      { _id: settlement._id, cooperativeId: coopId, status: settlement.status },
      {
        $set: {
          status: 'MISMATCH',
          ...mismatchLegacy,
          generationMismatch: true,
          generationDifference: diff,
          notes:
            `Wallet mismatch: Farmer.currentBalance=${farmerCurrentBalance}, ` +
            `liveLedgerBalance=${liveLedgerBalance}, diff=${diff}. ` +
            'Reconcile projection before settlement lock.',
        },
      },
      { returnDocument: 'after', session }
    );
    if (!updated) {
      throw retryableConflict('Settlement row changed concurrently during mismatch check; retry.');
    }
    return { outcome: 'mismatch', settlementId: settlement._id };
  }

  // Claim every planned recovery allocation once. The conditional
  // PLANNED -> APPLIED transition happens in the same transaction as the
  // wallet transfer and settlement row lock.
  const claim = await claimPlannedAllocations({
    cooperativeId: coopId,
    farmerId: settlement.farmerId,
    year: settlement.year,
    month: settlement.month,
    settlementId: settlement._id,
    batchId,
    session,
  });

  const draft = await computeFarmerV2Draft({
    cooperativeId: coopId,
    farmerId: settlement.farmerId,
    year: settlement.year,
    month: settlement.month,
    session,
    feedRecoveryOverride: claim.feedRecovery,
    deferredFeedRecoveryOverride: claim.deferredFeedRecovery,
    allocationIdsOverride: claim.ids,
  });
  const legacy = buildV2LegacyFields(draft);
  const settlementAmount = draft.entitlement.settlementAmount;
  const deferredFeedRecovery = round2(
    Math.max(0, Number(draft.deferredFeedRecovery) || 0)
  );
  // The single SETTLEMENT transfer moves the liability amount S plus any
  // applied deferred feed recovery that was never debited at purchase.
  // Feed debt stays in the allocation subledger; no artificial feed wallet
  // row is created and the transfer remains uncapped by the live wallet.
  const walletTransferAmount = round2(settlementAmount + deferredFeedRecovery);

  let ledgerEntryId = null;
  if (walletTransferAmount > 0) {
    const posted = await postWalletMovements({
      cooperativeId: coopId,
      farmerId: settlement.farmerId,
      session,
      allowNegativeBalance: true,
      conflictCode: 'FARMER_BALANCE_CONFLICT',
      conflictMessage: `Farmer balance changed concurrently during settlement: ${settlement.farmerId}`,
      movements: [{
        settlementId: settlement._id,
        batchId,
        type: 'SETTLEMENT',
        amount: -walletTransferAmount,
        description: `Settlement transfer ${settlement.settlementNumber}`,
        reference: settlement.settlementNumber,
        createdBy: userId,
        businessDate: getKenyaDateString(new Date()),
        idempotencyKey: `SETTLEMENT:${coopId}:${settlement._id}`,
        metadata: {
          year: settlement.year,
          month: settlement.month,
          openingDebtCarry: draft.openingDebtCarry,
          milkEarnings: draft.entitlement.milkEarnings,
          feedRecovery: draft.entitlement.feedRecovery,
          deferredFeedRecovery,
          otherDeductions: draft.entitlement.otherDeductions,
          settlementEntitlement: draft.entitlement.settlementEntitlement,
          settlementAmount,
          walletTransferAmount,
          debtCarry: draft.entitlement.debtCarry,
          note: 'Wallet-to-settlement-liability transfer plus deferred feed debt recovery; not a cash payment',
        },
        timestamp: new Date(),
      }],
    });
    ledgerEntryId = posted.entry._id;
  }

  const lockedAt = new Date();
  const updated = await Settlement.findOneAndUpdate(
    {
      _id: settlement._id,
      cooperativeId: coopId,
      status: settlement.status,
    },
    {
      $set: {
        status: 'SETTLED',
        settledBy: userId,
        settledAt: lockedAt,
        lockedAt,
        ledgerEntryId,
        ...legacy,
        generationMismatch: false,
        generationDifference: 0,
        amountPaid: 0,
        pendingReserved: 0,
        writtenOffNet: 0,
        paymentStatus: 'UNPAID',
      },
    },
    { returnDocument: 'after', session }
  );
  if (!updated) {
    throw retryableConflict('Settlement row changed concurrently during lock; retry.');
  }
  return {
    outcome: 'settled',
    settlementId: settlement._id,
    settlementAmount,
    ledgerEntryId,
  };
};

const finalizeSettlementBatch = async ({
  batchId,
  cooperativeId,
  userId,
  ip,
  correlationId,
  session,
}) => {
  const coopId = cooperativeId;
  const batch = await SettlementBatch.findOne({
    _id: batchId,
    cooperativeId: coopId,
  }).session(session);
  assertBatchBelongsToCoop(batch, coopId);

  if (['SETTLED', 'CLOSED'].includes(batch.status)) {
    const settlements = await Settlement.find({
      batchId: batch._id,
      cooperativeId: coopId,
    }).session(session);
    return buildSettlementReplayResult(batch, settlements);
  }
  if (!SETTLEMENT_RESUMABLE_BATCH_STATUSES.includes(batch.status)) {
    throw makeServiceError(
      `Batch is ${batch.status}, cannot finalize settlement`,
      'BATCH_STATE_CONFLICT',
      409
    );
  }

  const settlements = await Settlement.find({
    batchId: batch._id,
    cooperativeId: coopId,
  }).session(session);
  const settledRows = settlements.filter((s) => s.status === 'SETTLED');
  const mismatched = settlements.filter((s) => s.status === 'MISMATCH');
  const pendingRows = settlements.filter((s) => SETTLEMENT_PENDING_STATUSES.includes(s.status));
  const totalSettlementAmount = round2(
    settledRows.reduce((sum, s) => sum + Number(s.settlementAmount || 0), 0)
  );
  const totalDebtCarry = round2(
    settledRows.reduce((sum, s) => sum + Number(s.debtCarry || 0), 0)
  );

  const now = new Date();
  const set = {
    totalSettledFarmers: settledRows.length,
    totalMismatchedFarmers: mismatched.length,
    totalPayableToFarmers: totalSettlementAmount,
    totalOwedByFarmers: totalDebtCarry,
    totalPayable: totalSettlementAmount,
    totalFarmers: settlements.length,
    totalNetPayable: round2(
      settledRows.reduce((sum, s) => sum + Number(s.settlementEntitlement || 0), 0)
    ),
  };
  if (pendingRows.length > 0 || mismatched.length > 0) {
    set.status = 'PARTIALLY_SETTLED';
  } else if (settledRows.length === settlements.length) {
    set.status = 'SETTLED';
    set.settledBy = userId;
    set.settledAt = now;
  } else {
    set.status = 'PARTIALLY_SETTLED';
  }

  const updated = await SettlementBatch.findOneAndUpdate(
    {
      _id: batch._id,
      cooperativeId: coopId,
      status: { $in: SETTLEMENT_RESUMABLE_BATCH_STATUSES },
    },
    { $set: set },
    { returnDocument: 'after', session }
  );
  if (!updated) {
    throw retryableConflict('Batch changed concurrently during settlement finalize; retry.');
  }

  await createAuditLog(
    userId,
    'SETTLEMENT_BATCH_SETTLED',
    {
      batchId: updated._id,
      cooperativeId: coopId,
      status: updated.status,
      settledCount: settledRows.length,
      mismatchCount: mismatched.length,
      pendingCount: pendingRows.length,
      totalPayableToFarmers: updated.totalPayableToFarmers,
      totalOwedByFarmers: updated.totalOwedByFarmers,
      accountingVersion: 2,
      correlationId: correlationId || null,
    },
    ip,
    session
  );

  return {
    success: true,
    batch: updated,
    settledCount: settledRows.length,
    mismatchCount: mismatched.length,
    pendingCount: pendingRows.length,
    totalPayableToFarmers: updated.totalPayableToFarmers,
    totalOwedByFarmers: updated.totalOwedByFarmers,
  };
};

const settleBatch = async (batchId, userId, cooperativeId, ip = null, options = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const correlationId = options?.correlationId || null;
  const baseContext = settlementTxContext({
    operation: 'settleBatch',
    phase: 'settle_batch',
    batchId,
    cooperativeId: coopId,
    userId,
    correlationId,
  });

  try {
    // Phase 1: short transaction that locks SETTLING (or resumes an existing
    // SETTLING batch) and records the start audit atomically. It never loops
    // over farmers, so it does not hold locks during wallet posting.
    const lockPhase = await runWalletTransaction(async (session) => {
      const batch = await SettlementBatch.findOne({
        _id: batchId,
        cooperativeId: coopId,
      }).session(session);
      assertBatchBelongsToCoop(batch, coopId);

      // Retrying an already locked/closed batch returns the stored snapshot and
      // never re-claims allocations, reposts wallet transfers or reopens liability.
      if (['SETTLED', 'CLOSED'].includes(batch.status)) {
        const settlements = await Settlement.find({
          batchId: batch._id,
          cooperativeId: coopId,
        }).session(session);
        return { alreadyFinal: true, batch, settlements };
      }

      if (!batch.nextPeriodStart || !batch.periodStart || !batch.periodEnd) {
        const b = getPeriodBounds(batch.year, batch.month);
        batch.periodStart = batch.periodStart || b.periodStart;
        batch.periodEnd = batch.periodEnd || b.periodEnd;
        batch.nextPeriodStart = batch.nextPeriodStart || b.nextPeriodStart;
        await batch.save({ session });
      }

      const wasSettling = batch.status === 'SETTLING';
      if (!wasSettling && !SETTLEMENT_LOCKABLE_BATCH_STATUSES.includes(batch.status)) {
        throw makeServiceError(`Batch is ${batch.status}, cannot settle`, 'BATCH_STATE_CONFLICT', 409);
      }

      const periodClosed = isPeriodClosed(batch.nextPeriodStart);
      if (!periodClosed) {
        throw makeServiceError(
          `Cannot settle ${batch.year}-${String(batch.month).padStart(2, '0')}: ` +
            `period closes at ${new Date(batch.nextPeriodStart).toISOString()}.`,
          'PERIOD_NOT_CLOSED',
          409
        );
      }

      let lockedBatch = batch;
      if (!wasSettling) {
        lockedBatch = await SettlementBatch.findOneAndUpdate(
          {
            _id: batch._id,
            cooperativeId: coopId,
            status: { $in: SETTLEMENT_LOCKABLE_BATCH_STATUSES },
          },
          {
            $set: {
              status: 'SETTLING',
              settlingStartedBy: userId,
              settlingStartedAt: new Date(),
            },
          },
          { returnDocument: 'after', session }
        );
        if (!lockedBatch) {
          throw retryableConflict('Batch changed concurrently during settlement lock; retry.');
        }

        await ensureSettlementsForPlannedAllocations({
          batch: lockedBatch,
          cooperativeId: coopId,
          userId,
          session,
        });

        await createAuditLog(
          userId,
          'SETTLEMENT_BATCH_SETTLING_STARTED',
          {
            batchId: lockedBatch._id,
            cooperativeId: coopId,
            resumedFrom: batch.status,
            correlationId: correlationId || null,
          },
          ip,
          session
        );
      }
      return { alreadyFinal: false, batch: lockedBatch };
    }, {
      maxAttempts: 6,
      txOptions: TX_OPTS,
      context: { ...baseContext, phase: 'lock_or_resume' },
    });

    if (lockPhase.alreadyFinal) {
      return buildSettlementReplayResult(lockPhase.batch, lockPhase.settlements);
    }

    const lockedBatch = lockPhase.batch;

    // Phase 2: one short transaction per pending farmer. Failures are isolated
    // so committed farmers stay committed and a later call resumes the rest.
    const pendingRows = await Settlement.find({
      batchId: lockedBatch._id,
      cooperativeId: coopId,
      status: { $in: SETTLEMENT_PENDING_STATUSES },
    })
      .sort({ _id: 1 })
      .select('_id farmerId')
      .lean();

    let settledCount = 0;
    let mismatchCount = 0;
    const failures = [];

    for (const pendingRow of pendingRows) {
      const settlementId = pendingRow._id;
      const farmerContext = settlementTxContext({
        operation: 'settleBatch',
        phase: 'settle_farmer',
        batchId: lockedBatch._id,
        cooperativeId: coopId,
        userId,
        correlationId,
        settlementId,
        farmerId: pendingRow.farmerId,
      });
      try {
        const outcome = await runWalletTransaction(async (session) => settleSingleSettlement({
          settlementId,
          batchId: lockedBatch._id,
          cooperativeId: coopId,
          userId,
          session,
        }), {
          maxAttempts: 6,
          txOptions: TX_OPTS,
          context: farmerContext,
        });
        if (outcome.outcome === 'settled') settledCount += 1;
        else if (outcome.outcome === 'mismatch') mismatchCount += 1;
      } catch (error) {
        annotateSettlementError(error, farmerContext);
        failures.push({ settlementId: String(settlementId), error });
        logger.error('Settlement farmer transaction failed', {
          ...farmerContext,
          error: serializeErrorForLog(error),
        });
      }
    }

    // Phase 3: short finalize transaction recomputes aggregates from committed
    // settlement rows. Audit failure aborts only this phase, leaving the batch
    // resumable in SETTLING with per-farmer progress intact.
    let finalResult;
    try {
      finalResult = await runWalletTransaction(async (session) => finalizeSettlementBatch({
        batchId: lockedBatch._id,
        cooperativeId: coopId,
        userId,
        ip,
        correlationId,
        session,
      }), {
        maxAttempts: 6,
        txOptions: TX_OPTS,
        context: { ...baseContext, phase: 'finalize' },
      });
    } catch (error) {
      annotateSettlementError(error, {
        operation: 'settleBatch',
        phase: 'finalize',
        batchId: String(lockedBatch._id),
        cooperativeId: String(coopId),
        userId: String(userId),
        correlationId,
      });
      throw error;
    }

    if (failures.length > 0 && !finalResult.idempotentReplay) {
      const [firstFailure] = failures;
      const error = firstFailure.error;
      annotateSettlementError(error, {
        phase: 'settle_farmer',
        settlementId: firstFailure.settlementId,
      });
      try {
        error.failedSettlements = failures.map((failure) => ({
          settlementId: failure.settlementId,
          error: serializeErrorForLog(failure.error, { includeStack: false }),
        }));
        error.partialSettlement = {
          batchId: String(lockedBatch._id),
          status: finalResult.batch?.status || null,
          settledCount,
          mismatchCount,
          failedCount: failures.length,
        };
      } catch {
        // diagnostics are best effort; preserve the first failure
      }
      throw error;
    }

    if (finalResult.idempotentReplay) return finalResult;

    return {
      success: true,
      batch: finalResult.batch,
      settledCount,
      mismatchCount,
      totalPayableToFarmers: finalResult.batch.totalPayableToFarmers,
      totalOwedByFarmers: finalResult.batch.totalOwedByFarmers,
      pendingCount: finalResult.pendingCount,
    };
  } catch (error) {
    const previousContext = error && typeof error === 'object' ? error.settlementContext : null;
    annotateSettlementError(error, {
      ...baseContext,
      ...(previousContext?.phase ? {} : { phase: 'settle_batch' }),
    });
    logger.error('Settle batch error', {
      ...baseContext,
      error: serializeErrorForLog(error),
    });
    throw error;
  }
};

// ─── Close ───────────────────────────────────────────────────
const closeBatch = async (batchId, userId, cooperativeId, ip = null, options = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const correlationId = options?.correlationId || null;
  return runWalletTransaction(async (session) => {
    const batch = await SettlementBatch.findOne({
      _id: batchId,
      cooperativeId: coopId,
    }).session(session);
    assertBatchBelongsToCoop(batch, coopId);
    if (batch.status === 'CLOSED') {
      return { success: true, batch, idempotentReplay: true };
    }
    if (batch.status !== 'SETTLED') {
      throw makeServiceError(
        `Batch is ${batch.status}, can only close a fully SETTLED batch`,
        'BATCH_STATE_CONFLICT',
        409
      );
    }

    // Closing freezes allocations/calculation only. Unpaid liability and
    // active pending payment instructions remain valid and untouched.
    const closed = await SettlementBatch.findOneAndUpdate(
      { _id: batch._id, cooperativeId: coopId, status: 'SETTLED' },
      {
        $set: {
          status: 'CLOSED',
          closedBy: userId,
          closedAt: new Date(),
        },
      },
      { returnDocument: 'after', session }
    );
    if (!closed) {
      throw retryableConflict('Batch changed concurrently; retry close.');
    }

    await createAuditLog(
      userId,
      'SETTLEMENT_BATCH_CLOSED',
      {
        batchId: batch._id,
        cooperativeId: coopId,
        year: batch.year,
        month: batch.month,
        note: 'Frozen allocations/calculation; unpaid liabilities remain payable',
        correlationId: correlationId || null,
      },
      ip,
      session
    );

    return { success: true, batch: closed };
  }, {
    maxAttempts: 3,
    txOptions: TX_OPTS,
    context: settlementTxContext({
      operation: 'closeBatch',
      phase: 'close',
      batchId,
      cooperativeId: coopId,
      userId,
      correlationId,
    }),
  });
};

// ─── Payment lifecycle ───────────────────────────────────────
const PAYMENT_METHODS = ['CASH', 'BANK', 'MPESA', 'CHEQUE', 'INTERNAL_TRANSFER', 'OTHER'];

const getSettlementPayable = (settlement) => {
  if (Number(settlement.accountingVersion) === 2) {
    return round2(Number(settlement.settlementAmount) || 0);
  }
  // Legacy read-only helper; never treat missing amountPaid as full payable.
  return round2(
    settlement.amountPayable ??
      settlement.payableToFarmer ??
      settlement.totalPayable ??
      0
  );
};

const assertV2LockedSettlement = (settlement, cooperativeId) => {
  assertSettlementBelongsToCoop(settlement, cooperativeId);
  if (Number(settlement.accountingVersion) !== 2) {
    throw makeServiceError(
      'Settlement is not baselined to v2 accounting; resolve historical migration exceptions first',
      'LEGACY_SETTLEMENT_UNBASELINED',
      409
    );
  }
  if (settlement.status !== 'SETTLED') {
    throw makeServiceError(
      `Settlement is ${settlement.status}; payments require a locked SETTLED settlement`,
      'SETTLEMENT_NOT_LOCKED',
      409
    );
  }
};

const paymentStatusFor = (settlement) => {
  const amountPaid = round2(Number(settlement.amountPaid) || 0);
  const settlementAmount = round2(Number(settlement.settlementAmount) || 0);
  if (amountPaid >= settlementAmount - 0.001) return 'PAID';
  if (amountPaid > 0.001) return 'PARTIALLY_PAID';
  return 'UNPAID';
};

const recordPayment = async (
  settlementId,
  { amount, method, reference, externalReference, notes },
  userId,
  cooperativeId,
  ip = null,
  idempotencyKey = null
) => {
  const coopId = requireCooperativeId(cooperativeId);
  if (!PAYMENT_METHODS.includes(method)) {
    throw makeServiceError(
      `Payment method must be one of: ${PAYMENT_METHODS.join(', ')}`,
      'INVALID_PAYMENT_METHOD',
      400
    );
  }
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw makeServiceError('Payment amount must be a positive number', 'INVALID_AMOUNT', 400);
  }
  const newAmount = money(numericAmount);
  if (!(newAmount > 0)) {
    throw makeServiceError('Payment amount must be at least 0.01', 'INVALID_AMOUNT', 400);
  }
  const normalizedKey =
    typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : null;

  return runWalletTransaction(async (session) => {
    if (normalizedKey) {
      const existing = await Payment.findOne({
        cooperativeId: coopId,
        idempotencyKey: normalizedKey,
      }).session(session);
      if (existing) {
        const samePayload =
          String(existing.settlementId) === String(settlementId) &&
          amountsMatch(existing.amount, newAmount) &&
          existing.method === method;
        if (!samePayload) {
          throw makeServiceError(
            'Idempotency key was already used with a different payment payload',
            'PAYMENT_IDEMPOTENCY_CONFLICT',
            409
          );
        }
        const settlement = await Settlement.findOne({
          _id: existing.settlementId,
          cooperativeId: coopId,
        }).session(session);
        return {
          success: true,
          payment: existing,
          settlement: attachV2Liability(settlement),
          idempotentReplay: true,
        };
      }
    }

    const settlement = await Settlement.findOne({
      _id: settlementId,
      cooperativeId: coopId,
    }).session(session);
    assertV2LockedSettlement(settlement, coopId);

    // Atomic reservation: amountPaid + pendingReserved + writtenOffNet + new <= S.
    // Every reservation writes the Settlement row so concurrent requests
    // serialize on that document and cannot over-reserve.
    const reserved = await Settlement.findOneAndUpdate(
      {
        _id: settlement._id,
        cooperativeId: coopId,
        status: 'SETTLED',
        accountingVersion: 2,
        $expr: {
          $lte: [
            {
              $add: [
                { $ifNull: ['$amountPaid', 0] },
                { $ifNull: ['$pendingReserved', 0] },
                { $ifNull: ['$writtenOffNet', 0] },
                newAmount,
              ],
            },
            { $ifNull: ['$settlementAmount', 0] },
          ],
        },
      },
      { $inc: { pendingReserved: newAmount } },
      { returnDocument: 'after', session }
    );
    if (!reserved) {
      const latest = await Settlement.findOne({
        _id: settlement._id,
        cooperativeId: coopId,
      }).session(session).lean();
      if (!latest) throw makeServiceError('Settlement not found', 'NOT_FOUND', 404);
      assertV2LockedSettlement(latest, coopId);
      const outstanding = computeOutstandingLiability(latest);
      throw makeServiceError(
        `Payment reservation exceeds outstanding settlement capacity (${outstanding?.totalUnallocatedCapacity ?? 0} available)`,
        'PAYMENT_CAPACITY_EXCEEDED',
        409
      );
    }

    let payment;
    try {
      [payment] = await Payment.create([{
        cooperativeId: coopId,
        farmerId: settlement.farmerId,
        settlementId: settlement._id,
        batchId: settlement.batchId,
        amount: newAmount,
        method,
        reference: reference || settlement.settlementNumber,
        externalReference,
        notes,
        status: 'PENDING',
        createdBy: userId,
        idempotencyKey: normalizedKey || undefined,
      }], { session });
    } catch (error) {
      if (error && error.code === 11000 && normalizedKey) {
        // Abort this transaction's reservation and let the caller retry; the
        // fresh attempt observes the winning idempotency row and replays it.
        throw retryableConflict('Payment idempotency key raced; retry.');
      }
      throw error;
    }

    await createAuditLog(
      userId,
      'PAYMENT_RECORDED',
      {
        paymentId: payment._id,
        settlementId: settlement._id,
        cooperativeId: coopId,
        amount: newAmount,
        method,
        pendingReserved: reserved.pendingReserved,
        settlementAmount: reserved.settlementAmount,
      },
      ip,
      session
    );

    return { success: true, payment, settlement: attachV2Liability(reserved), idempotentReplay: false };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

const getPaymentInSession = async ({ paymentId, cooperativeId, session }) => {
  const payment = await Payment.findOne({
    _id: paymentId,
    cooperativeId,
  }).session(session);
  if (!payment) throw makeServiceError('Payment not found', 'NOT_FOUND', 404);
  return payment;
};

const assertPaymentTerminalConflict = (payment, allowedFrom, command) => {
  if (payment.status === allowedFrom) return;
  const terminalSame =
    (command === 'confirm' && payment.status === 'CONFIRMED') ||
    (command === 'cancel' && payment.status === 'CANCELLED') ||
    (command === 'fail' && payment.status === 'FAILED') ||
    (command === 'reverse' && payment.status === 'REVERSED');
  if (!terminalSame) {
    throw makeServiceError(
      `Payment is ${payment.status} and cannot ${command}`,
      'PAYMENT_STATE_CONFLICT',
      409,
      { paymentStatus: payment.status }
    );
  }
};

const confirmPayment = async (paymentId, userId, externalReference, cooperativeId, ip = null) => {
  const coopId = requireCooperativeId(cooperativeId);
  return runWalletTransaction(async (session) => {
    const existing = await getPaymentInSession({ paymentId, cooperativeId: coopId, session });
    if (existing.status === 'CONFIRMED') {
      const settlement = await Settlement.findOne({
        _id: existing.settlementId,
        cooperativeId: coopId,
      }).session(session);
      return { success: true, payment: existing, settlement: attachV2Liability(settlement), idempotentReplay: true };
    }
    if (existing.status !== 'PENDING') {
      throw makeServiceError(
        `Payment is ${existing.status} and cannot confirm`,
        'PAYMENT_STATE_CONFLICT',
        409,
        { paymentStatus: existing.status }
      );
    }

    const amount = money(existing.amount);
    const confirmed = await Payment.findOneAndUpdate(
      {
        _id: existing._id,
        cooperativeId: coopId,
        status: 'PENDING',
      },
      {
        $set: {
          status: 'CONFIRMED',
          confirmedBy: userId,
          confirmedAt: new Date(),
          ...(externalReference ? { externalReference } : {}),
        },
      },
      { returnDocument: 'after', session }
    );
    if (!confirmed) {
      throw retryableConflict('Payment changed concurrently; retry confirmation.');
    }

    const settlement = await Settlement.findOneAndUpdate(
      {
        _id: existing.settlementId,
        cooperativeId: coopId,
        status: 'SETTLED',
        accountingVersion: 2,
        $expr: { $gte: [{ $ifNull: ['$pendingReserved', 0] }, amount] },
      },
      { $inc: { pendingReserved: -amount, amountPaid: amount } },
      { returnDocument: 'after', session }
    );
    if (!settlement) {
      throw makeServiceError(
        'Settlement reservation is missing or changed concurrently; retry confirmation',
        'PAYMENT_RESERVATION_CONFLICT',
        409
      );
    }

    const paymentStatus = paymentStatusFor(settlement);
    const updatedSettlement = await Settlement.findOneAndUpdate(
      { _id: settlement._id, cooperativeId: coopId },
      { $set: { paymentStatus } },
      { returnDocument: 'after', session }
    );

    await createAuditLog(
      userId,
      'PAYMENT_CONFIRMED',
      {
        paymentId: confirmed._id,
        settlementId: confirmed.settlementId,
        cooperativeId: coopId,
        amount,
        totalPaid: updatedSettlement.amountPaid,
        pendingReserved: updatedSettlement.pendingReserved,
        externalReference: externalReference || null,
      },
      ip,
      session
    );

    return { success: true, payment: confirmed, settlement: attachV2Liability(updatedSettlement) };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

const terminatePendingPayment = async ({
  paymentId,
  cooperativeId,
  userId,
  reason = '',
  ip = null,
  terminalStatus,
  command,
}) => {
  const coopId = requireCooperativeId(cooperativeId);
  return runWalletTransaction(async (session) => {
    const existing = await getPaymentInSession({ paymentId, cooperativeId: coopId, session });
    if (existing.status === terminalStatus) {
      const settlement = await Settlement.findOne({
        _id: existing.settlementId,
        cooperativeId: coopId,
      }).session(session);
      return { success: true, payment: existing, settlement: attachV2Liability(settlement), idempotentReplay: true };
    }
    assertPaymentTerminalConflict(existing, 'PENDING', command);
    if (existing.status !== 'PENDING') {
      throw makeServiceError(
        `Payment is ${existing.status} and cannot ${command}`,
        'PAYMENT_STATE_CONFLICT',
        409,
        { paymentStatus: existing.status }
      );
    }
    const amount = money(existing.amount);
    const now = new Date();
    const set = {
      status: terminalStatus,
      ...(terminalStatus === 'CANCELLED'
        ? { cancelledBy: userId, cancelledAt: now, cancelReason: String(reason || '').trim() }
        : { failedBy: userId, failedAt: now, failureReason: String(reason || '').trim() }),
    };
    const updatedPayment = await Payment.findOneAndUpdate(
      { _id: existing._id, cooperativeId: coopId, status: 'PENDING' },
      { $set: set },
      { returnDocument: 'after', session }
    );
    if (!updatedPayment) {
      throw retryableConflict(`Payment changed concurrently; retry ${command}.`);
    }

    const settlement = await Settlement.findOneAndUpdate(
      {
        _id: existing.settlementId,
        cooperativeId: coopId,
        status: 'SETTLED',
        accountingVersion: 2,
        $expr: { $gte: [{ $ifNull: ['$pendingReserved', 0] }, amount] },
      },
      { $inc: { pendingReserved: -amount } },
      { returnDocument: 'after', session }
    );
    if (!settlement) {
      throw makeServiceError(
        'Settlement reservation is missing or changed concurrently',
        'PAYMENT_RESERVATION_CONFLICT',
        409
      );
    }

    await createAuditLog(
      userId,
      terminalStatus === 'CANCELLED' ? 'PAYMENT_CANCELLED' : 'PAYMENT_FAILED',
      {
        paymentId: updatedPayment._id,
        settlementId: updatedPayment.settlementId,
        cooperativeId: coopId,
        amount,
        reason: String(reason || '').trim(),
        pendingReserved: settlement.pendingReserved,
      },
      ip,
      session
    );

    return { success: true, payment: updatedPayment, settlement: attachV2Liability(settlement) };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

const cancelPayment = async (paymentId, userId, cooperativeId, reason = '', ip = null) =>
  terminatePendingPayment({
    paymentId,
    cooperativeId,
    userId,
    reason,
    ip,
    terminalStatus: 'CANCELLED',
    command: 'cancel',
  });

const failPayment = async (paymentId, userId, cooperativeId, reason = '', ip = null) =>
  terminatePendingPayment({
    paymentId,
    cooperativeId,
    userId,
    reason,
    ip,
    terminalStatus: 'FAILED',
    command: 'fail',
  });

const reversePayment = async (
  paymentId,
  userId,
  cooperativeId,
  reason = '',
  reversalReference = '',
  ip = null
) => {
  const coopId = requireCooperativeId(cooperativeId);
  return runWalletTransaction(async (session) => {
    const existing = await getPaymentInSession({ paymentId, cooperativeId: coopId, session });
    if (existing.status === 'REVERSED') {
      const settlement = await Settlement.findOne({
        _id: existing.settlementId,
        cooperativeId: coopId,
      }).session(session);
      return { success: true, payment: existing, settlement: attachV2Liability(settlement), idempotentReplay: true };
    }
    if (existing.status !== 'CONFIRMED') {
      throw makeServiceError(
        `Payment is ${existing.status}; only a CONFIRMED payment can be reversed`,
        'PAYMENT_STATE_CONFLICT',
        409,
        { paymentStatus: existing.status }
      );
    }
    const amount = money(existing.amount);
    const reversedPayment = await Payment.findOneAndUpdate(
      { _id: existing._id, cooperativeId: coopId, status: 'CONFIRMED' },
      {
        $set: {
          status: 'REVERSED',
          reversedBy: userId,
          reversedAt: new Date(),
          reversalReason: String(reason || '').trim(),
          reversalReference: reversalReference ? String(reversalReference).trim() : undefined,
        },
      },
      { returnDocument: 'after', session }
    );
    if (!reversedPayment) {
      throw retryableConflict('Payment changed concurrently; retry reversal.');
    }

    const settlement = await Settlement.findOneAndUpdate(
      {
        _id: existing.settlementId,
        cooperativeId: coopId,
        status: 'SETTLED',
        accountingVersion: 2,
        $expr: { $gte: [{ $ifNull: ['$amountPaid', 0] }, amount] },
      },
      { $inc: { amountPaid: -amount } },
      { returnDocument: 'after', session }
    );
    if (!settlement) {
      throw makeServiceError(
        'Confirmed paid cash is missing or changed concurrently; reversal rejected',
        'PAYMENT_REVERSAL_CONFLICT',
        409
      );
    }

    const paymentStatus = paymentStatusFor(settlement);
    const updatedSettlement = await Settlement.findOneAndUpdate(
      { _id: settlement._id, cooperativeId: coopId },
      { $set: { paymentStatus } },
      { returnDocument: 'after', session }
    );

    await createAuditLog(
      userId,
      'PAYMENT_REVERSED',
      {
        paymentId: reversedPayment._id,
        settlementId: reversedPayment.settlementId,
        cooperativeId: coopId,
        amount,
        reason: String(reason || '').trim(),
        reversalReference: reversalReference || null,
        amountPaid: updatedSettlement.amountPaid,
        outstandingLiability: round2(
          Number(updatedSettlement.settlementAmount || 0) -
            Number(updatedSettlement.amountPaid || 0) -
            Number(updatedSettlement.writtenOffNet || 0)
        ),
      },
      ip,
      session
    );

    return { success: true, payment: reversedPayment, settlement: attachV2Liability(updatedSettlement) };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

// ─── Reads ───────────────────────────────────────────────────
const attachV2Liability = (settlement) => {
  if (!settlement) return settlement;
  const plain = typeof settlement.toObject === 'function' ? settlement.toObject() : settlement;
  if (Number(plain.accountingVersion) !== 2) return settlement;
  const liability = computeOutstandingLiability(plain);
  return { ...plain, ...liability };
};

const getBatch = async (batchId, cooperativeId) => {
  const coopId = requireCooperativeId(cooperativeId);
  const batch = await SettlementBatch.findOne({ _id: batchId, cooperativeId: coopId })
    .populate('generatedBy', 'name')
    .populate('approvedBy', 'name')
    .populate('settledBy', 'name')
    .populate('closedBy', 'name')
    .lean();
  if (!batch) throw makeServiceError('Batch not found', 'NOT_FOUND', 404);
  return batch;
};

const getBatchSettlements = async (batchId, cooperativeId, query = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const pageNumber = Math.max(1, parseInt(query.page, 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (pageNumber - 1) * pageSize;

  const batch = await SettlementBatch.findOne({ _id: batchId, cooperativeId: coopId }).select('_id');
  if (!batch) throw makeServiceError('Batch not found', 'NOT_FOUND', 404);

  const filter = { batchId, cooperativeId: coopId };
  if (query.farmerId) filter.farmerId = query.farmerId;
  if (query.status) filter.status = query.status;

  const [settlements, total] = await Promise.all([
    Settlement.find(filter)
      .populate('farmerId', 'name phone farmer_code')
      .populate('settledBy', 'name')
      .sort({ periodStart: -1 })
      .skip(skip)
      .limit(pageSize)
      .lean(),
    Settlement.countDocuments(filter),
  ]);

  return {
    settlements: settlements.map(attachV2Liability),
    total,
    page: pageNumber,
    limit: pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
};

const getFarmerSettlements = async (farmerId, cooperativeId, limit = 12, status = null) => {
  const coopId = requireCooperativeId(cooperativeId);
  const filter = { cooperativeId: coopId, farmerId };
  if (status) filter.status = status;
  const rows = await Settlement.find(filter)
    .populate('settledBy', 'name')
    .sort({ periodStart: -1 })
    .limit(Math.min(500, parseInt(limit, 10) || 12))
    .lean();
  return rows.map(attachV2Liability);
};

const getBatches = async (cooperativeId, query = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const pageNumber = Math.max(1, parseInt(query.page, 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (pageNumber - 1) * pageSize;
  const filter = { cooperativeId: coopId };
  if (query.status) filter.status = query.status;

  const [batches, total] = await Promise.all([
    SettlementBatch.find(filter)
      .populate('generatedBy', 'name')
      .populate('approvedBy', 'name')
      .populate('settledBy', 'name')
      .populate('closedBy', 'name')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize)
      .lean(),
    SettlementBatch.countDocuments(filter),
  ]);

  return {
    batches,
    total,
    page: pageNumber,
    limit: pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
};

const getPayment = async (paymentId, cooperativeId) => {
  const coopId = requireCooperativeId(cooperativeId);
  const payment = await Payment.findOne({ _id: paymentId, cooperativeId: coopId })
    .populate('confirmedBy', 'name')
    .populate('cancelledBy', 'name')
    .populate('failedBy', 'name')
    .populate('reversedBy', 'name')
    .lean();
  if (!payment) throw makeServiceError('Payment not found', 'NOT_FOUND', 404);
  return payment;
};

const listPayments = async (cooperativeId, query = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const pageNumber = Math.max(1, parseInt(query.page, 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(query.limit, 10) || 50));
  const skip = (pageNumber - 1) * pageSize;
  const filter = { cooperativeId: coopId };
  if (query.settlementId) filter.settlementId = query.settlementId;
  if (query.farmerId) filter.farmerId = query.farmerId;
  if (query.status) filter.status = query.status;
  const [payments, total] = await Promise.all([
    Payment.find(filter)
      .populate('farmerId', 'name farmer_code')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize)
      .lean(),
    Payment.countDocuments(filter),
  ]);
  return {
    payments,
    total,
    page: pageNumber,
    limit: pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
};

// ─── Override flow (MISMATCH reconciliation hold) ────────────
// Overrides adjust only the held settlement's entitlement through the same v2
// lock mechanics. They never create a second feed/wallet path.
const requestSettlementOverride = async (
  settlementId,
  userId,
  reason,
  cooperativeId,
  ip = null
) => {
  const coopId = requireCooperativeId(cooperativeId);
  if (!reason || !String(reason).trim()) {
    throw makeServiceError('Override reason is required', 'INVALID_OVERRIDE', 400);
  }
  return runWalletTransaction(async (session) => {
    const settlement = await Settlement.findOne({
      _id: settlementId,
      cooperativeId: coopId,
    }).session(session);
    assertSettlementBelongsToCoop(settlement, coopId);
    if (!['MISMATCH', 'GENERATED'].includes(settlement.status)) {
      throw makeServiceError(
        `Settlement is ${settlement.status}; override can only be requested from MISMATCH or GENERATED`,
        'SETTLEMENT_STATE_CONFLICT',
        409
      );
    }
    const farmer = await Farmer.findOne({
      _id: settlement.farmerId,
      cooperativeId: coopId,
    })
      .select('currentBalance name farmer_code')
      .session(session)
      .lean();
    if (!farmer) throw makeServiceError('Farmer not found', 'NOT_FOUND', 404);
    const expectedBalance = round2(Number(settlement.settlementEntitlement) || 0);
    const actualBalance = round2(Number(farmer.currentBalance) || 0);
    const difference = round2(expectedBalance - actualBalance);

    const updated = await Settlement.findOneAndUpdate(
      { _id: settlement._id, cooperativeId: coopId, status: settlement.status },
      {
        $set: {
          status: 'OVERRIDE_REQUESTED',
          overrideRequest: {
            requestedBy: userId,
            requestedAt: new Date(),
            reason: String(reason).trim(),
            expectedBalance,
            actualBalance,
            difference,
            status: 'PENDING',
          },
        },
      },
      { returnDocument: 'after', session }
    );
    if (!updated) throw retryableConflict('Settlement changed concurrently; retry override request.');

    await createAuditLog(
      userId,
      'SETTLEMENT_OVERRIDE_REQUESTED',
      {
        settlementId: settlement._id,
        cooperativeId: coopId,
        reason: String(reason).trim(),
        expectedBalance,
        actualBalance,
        difference,
      },
      ip,
      session
    );
    return { settlement: updated, expectedBalance, actualBalance, difference };
  }, { maxAttempts: 3, txOptions: TX_OPTS });
};

const approveSettlementOverride = async (
  settlementId,
  userId,
  resolutionType,
  manualAmount,
  notes,
  cooperativeId,
  ip = null
) => {
  const coopId = requireCooperativeId(cooperativeId);
  const allowed = ['ACCEPT_ACTUAL', 'KEEP_ORIGINAL', 'MANUAL_AMOUNT'];
  if (!allowed.includes(resolutionType)) {
    throw makeServiceError(
      `resolutionType must be one of: ${allowed.join(', ')}`,
      'INVALID_OVERRIDE',
      400
    );
  }
  return runWalletTransaction(async (session) => {
    const settlement = await Settlement.findOne({
      _id: settlementId,
      cooperativeId: coopId,
    }).session(session);
    assertSettlementBelongsToCoop(settlement, coopId);
    if (settlement.status !== 'OVERRIDE_REQUESTED') {
      throw makeServiceError(
        `Settlement is ${settlement.status}; must be OVERRIDE_REQUESTED to approve`,
        'SETTLEMENT_STATE_CONFLICT',
        409
      );
    }
    if (!settlement.overrideRequest || settlement.overrideRequest.status !== 'PENDING') {
      throw makeServiceError('No pending override request on this settlement', 'OVERRIDE_CONFLICT', 409);
    }
    if (
      settlement.overrideRequest.requestedBy &&
      String(settlement.overrideRequest.requestedBy) === String(userId)
    ) {
      throw makeServiceError(
        'Approver must be a different user from the override requester',
        'DUAL_CONTROL_REQUIRED',
        409
      );
    }
    const batch = await SettlementBatch.findOne({
      _id: settlement.batchId,
      cooperativeId: coopId,
    }).session(session);
    if (!batch) throw makeServiceError('Batch not found', 'NOT_FOUND', 404);
    if (['SETTLING', 'SETTLED', 'CLOSED'].includes(batch.status)) {
      throw makeServiceError('Batch is already locked; override cannot alter settling or closed periods', 'PERIOD_LOCKED', 409);
    }
    const current = await computeFarmerV2Draft({
      cooperativeId: coopId,
      farmerId: settlement.farmerId,
      year: settlement.year,
      month: settlement.month,
      session,
    });
    let resolutionAmount;
    if (resolutionType === 'ACCEPT_ACTUAL') {
      resolutionAmount = current.entitlement.settlementAmount;
    } else if (resolutionType === 'KEEP_ORIGINAL') {
      resolutionAmount = round2(Number(settlement.settlementAmount) || 0);
    } else {
      const n = Number(manualAmount);
      if (!Number.isFinite(n) || n < 0) {
        throw makeServiceError('manualAmount must be a non-negative number', 'INVALID_OVERRIDE', 400);
      }
      resolutionAmount = money(n);
    }

    const now = new Date();
    const updated = await Settlement.findOneAndUpdate(
      {
        _id: settlement._id,
        cooperativeId: coopId,
        status: 'OVERRIDE_REQUESTED',
      },
      {
        $set: {
          status: 'MISMATCH',
          generationMismatch: true,
          overrideRequest: {
            ...(settlement.overrideRequest.toObject?.() ?? settlement.overrideRequest),
            status: 'APPROVED',
            approvedBy: userId,
            approvedAt: now,
            resolutionType,
            resolutionAmount,
            resolutionNotes: notes ? String(notes).trim() : '',
          },
          notes: `Override ${resolutionType} recorded (KES ${resolutionAmount}); wallet mismatch must still reconcile before lock.`,
        },
      },
      { returnDocument: 'after', session }
    );
    if (!updated) throw retryableConflict('Settlement changed concurrently; retry override approval.');

    await createAuditLog(
      userId,
      'SETTLEMENT_OVERRIDE_APPROVED',
      {
        settlementId: settlement._id,
        cooperativeId: coopId,
        resolutionType,
        resolutionAmount,
        notes: notes || '',
      },
      ip,
      session
    );
    return { settlement: updated, resolutionAmount, resolutionType };
  }, { maxAttempts: 3, txOptions: TX_OPTS });
};

const rejectSettlementOverride = async (
  settlementId,
  userId,
  notes,
  cooperativeId,
  ip = null
) => {
  const coopId = requireCooperativeId(cooperativeId);
  return runWalletTransaction(async (session) => {
    const settlement = await Settlement.findOne({
      _id: settlementId,
      cooperativeId: coopId,
    }).session(session);
    assertSettlementBelongsToCoop(settlement, coopId);
    if (settlement.status !== 'OVERRIDE_REQUESTED') {
      throw makeServiceError(
        `Settlement is ${settlement.status}; can only reject a pending OVERRIDE_REQUESTED`,
        'SETTLEMENT_STATE_CONFLICT',
        409
      );
    }
    const updated = await Settlement.findOneAndUpdate(
      { _id: settlement._id, cooperativeId: coopId, status: 'OVERRIDE_REQUESTED' },
      {
        $set: {
          status: 'MISMATCH',
          'overrideRequest.status': 'REJECTED',
          'overrideRequest.approvedBy': userId,
          'overrideRequest.approvedAt': new Date(),
          'overrideRequest.resolutionNotes': notes ? String(notes).trim() : 'Rejected',
        },
      },
      { returnDocument: 'after', session }
    );
    if (!updated) throw retryableConflict('Settlement changed concurrently; retry rejection.');
    await createAuditLog(
      userId,
      'SETTLEMENT_OVERRIDE_REJECTED',
      { settlementId: settlement._id, cooperativeId: coopId, notes: notes || '' },
      ip,
      session
    );
    return { settlement: updated };
  }, { maxAttempts: 3, txOptions: TX_OPTS });
};

const getPendingOverrides = async (cooperativeId, query = {}) => {
  const coopId = requireCooperativeId(cooperativeId);
  const page = parseInt(query.page, 10) || 1;
  const limit = Math.min(200, parseInt(query.limit, 10) || 20);
  const skip = (page - 1) * limit;
  const filter = {
    cooperativeId: coopId,
    status: 'OVERRIDE_REQUESTED',
    'overrideRequest.status': 'PENDING',
  };
  const [items, total] = await Promise.all([
    Settlement.find(filter)
      .populate('farmerId', 'name farmer_code phone')
      .populate('overrideRequest.requestedBy', 'name')
      .sort({ 'overrideRequest.requestedAt': -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Settlement.countDocuments(filter),
  ]);
  return {
    overrides: items,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 0,
  };
};

module.exports = {
  getPeriodBounds,
  assertPeriodOpen,
  PeriodLockedError,
  incrementFarmerBalance,
  generateSettlementNumber,
  allocateSettlementNumbers,

  generateSettlements,
  approveBatch,
  settleBatch,
  closeBatch,

  PAYMENT_METHODS,
  getSettlementPayable,
  recordPayment,
  confirmPayment,
  cancelPayment,
  failPayment,
  reversePayment,
  getPayment,
  listPayments,

  requestSettlementOverride,
  approveSettlementOverride,
  rejectSettlementOverride,
  getPendingOverrides,

  getBatch,
  getBatchSettlements,
  getFarmerSettlements,
  getBatches,
};
