const crypto = require('crypto');
const mongoose = require('mongoose');
const Cooperative = require('../models/cooperative');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const RateVersion = require('../models/rateVersion');
const Transaction = require('../models/transaction');
const AuditLog = require('../models/auditLog');
const MilkRateReconciliation = require('../models/milkRateReconciliation');
const MilkRateAdjustment = require('../models/milkRateAdjustment');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { isValidDateString } = require('../utils/dateUtils');
const { roundPayout, calculateRemainingCredit } = require('../utils/milkRateReconciliationMath');
const logger = require('../utils/logger');

const asId = (value) => String(value || '');
const roundSum = (value) => roundPayout(value || 0);

const validateRequest = async ({ cooperativeId, targetRateVersionId, startDate, endDate, reason }) => {
  if (!mongoose.isValidObjectId(cooperativeId)) throw new Error('A valid cooperative is required');
  if (!mongoose.isValidObjectId(targetRateVersionId)) throw new Error('A valid target milk rate version is required');
  if (!startDate || !endDate || !isValidDateString(startDate) || !isValidDateString(endDate)) {
    throw new Error('Use valid collection dates in YYYY-MM-DD format');
  }
  if (startDate > endDate) throw new Error('Start date must be on or before end date');
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (cleanReason.length < 5 || cleanReason.length > 500) {
    throw new Error('Enter a reconciliation reason between 5 and 500 characters');
  }

  const cooperative = await Cooperative.findById(cooperativeId).select('_id name').lean();
  if (!cooperative) throw new Error('Cooperative not found');

  const targetRateVersion = await RateVersion.findOne({
    _id: targetRateVersionId,
    cooperativeId: cooperative._id,
    type: 'milk',
  }).lean();
  if (!targetRateVersion || !Number.isFinite(Number(targetRateVersion.rate)) || Number(targetRateVersion.rate) <= 0) {
    throw new Error('Target milk rate version was not found for this cooperative');
  }

  return { cooperative, targetRateVersion, cleanReason };
};

const buildSnapshot = async ({ cooperativeId, targetRateVersion, startDate, endDate }) => {
  const targetRate = Number(targetRateVersion.rate);
  const transactions = await Transaction.find({
    cooperativeId,
    type: 'milk',
    status: 'completed',
    collectionDate: { $gte: startDate, $lte: endDate },
  })
    .select('_id farmer_id litres payout rate_version_id collectionDate')
    .sort({ _id: 1 })
    .lean();

  const sourceVersionIds = [...new Set(
    transactions.map((tx) => asId(tx.rate_version_id)).filter(Boolean)
  )];
  const farmerIds = [...new Set(transactions.map((tx) => asId(tx.farmer_id)).filter(Boolean))];
  const [sourceVersions, previousAdjustments, validFarmers] = await Promise.all([
    sourceVersionIds.length
      ? RateVersion.find({
          _id: { $in: sourceVersionIds },
          cooperativeId,
          type: 'milk',
        }).select('_id rate').lean()
      : [],
    transactions.length
      ? MilkRateAdjustment.find({
          cooperativeId,
          transactionId: { $in: transactions.map((tx) => tx._id) },
        }).select('transactionId amount').lean()
      : [],
    farmerIds.length
      ? Farmer.find({ _id: { $in: farmerIds }, cooperativeId }).select('_id').lean()
      : [],
  ]);

  const validFarmerIds = new Set(validFarmers.map((farmer) => asId(farmer._id)));
  const ratesById = new Map(sourceVersions.map((version) => [asId(version._id), Number(version.rate)]));
  const priorByTransaction = new Map();
  for (const adjustment of previousAdjustments) {
    const key = asId(adjustment.transactionId);
    priorByTransaction.set(key, roundSum((priorByTransaction.get(key) || 0) + Number(adjustment.amount || 0)));
  }

  const snapshotRows = [];
  const candidates = [];
  const sourceBreakdown = new Map();
  let excludedMissingRateCount = 0;
  let excludedInvalidTransactionCount = 0;
  let excludedMissingFarmerCount = 0;
  let skippedRateNotHigherCount = 0;
  let alreadyFullyCreditedCount = 0;
  let underpaidTransactionCount = 0;
  let totalLitres = 0;
  let originalPayout = 0;
  let targetPayout = 0;
  let previouslyCredited = 0;

  for (const tx of transactions) {
    const transactionId = asId(tx._id);
    const sourceRateVersionId = asId(tx.rate_version_id);
    const sourceRate = ratesById.get(sourceRateVersionId);
    const litres = Number(tx.litres);
    const payout = Number(tx.payout);
    const prior = priorByTransaction.get(transactionId) || 0;
    const farmerId = asId(tx.farmer_id);

    snapshotRows.push({
      transactionId,
      farmerId,
      collectionDate: tx.collectionDate || '',
      sourceRateVersionId,
      sourceRate: Number.isFinite(sourceRate) ? sourceRate : null,
      litres: Number.isFinite(litres) ? litres : null,
      payout: Number.isFinite(payout) ? payout : null,
      previouslyCredited: prior,
    });

    if (!Number.isFinite(sourceRate)) {
      excludedMissingRateCount += 1;
      continue;
    }
    if (!Number.isFinite(litres) || litres <= 0 || !Number.isFinite(payout) || payout < 0) {
      excludedInvalidTransactionCount += 1;
      continue;
    }
    if (!farmerId || !validFarmerIds.has(farmerId)) {
      excludedMissingFarmerCount += 1;
      continue;
    }
    if (sourceRate >= targetRate) {
      skippedRateNotHigherCount += 1;
      continue;
    }

    underpaidTransactionCount += 1;
    const calculation = calculateRemainingCredit({
      litres,
      sourceRate,
      targetRate,
      originalPayout: payout,
      previouslyCredited: prior,
    });
    totalLitres = roundSum(totalLitres + litres);
    originalPayout = roundSum(originalPayout + payout);
    targetPayout = roundSum(targetPayout + calculation.targetPayout);
    previouslyCredited = roundSum(previouslyCredited + prior);

    let bucket = sourceBreakdown.get(sourceRateVersionId);
    if (!bucket) {
      bucket = {
        sourceRateVersionId,
        sourceRate,
        transactionCount: 0,
        farmerIds: new Set(),
        litres: 0,
        originalPayout: 0,
        targetPayout: 0,
        previouslyCredited: 0,
        amountToCredit: 0,
      };
      sourceBreakdown.set(sourceRateVersionId, bucket);
    }
    bucket.transactionCount += 1;
    bucket.farmerIds.add(farmerId);
    bucket.litres = roundSum(bucket.litres + litres);
    bucket.originalPayout = roundSum(bucket.originalPayout + payout);
    bucket.targetPayout = roundSum(bucket.targetPayout + calculation.targetPayout);
    bucket.previouslyCredited = roundSum(bucket.previouslyCredited + prior);
    bucket.amountToCredit = roundSum(bucket.amountToCredit + calculation.amountToCredit);

    if (!calculation.eligible) {
      alreadyFullyCreditedCount += 1;
      continue;
    }

    candidates.push({
      transactionId: tx._id,
      farmerId: tx.farmer_id,
      sourceRateVersionId: tx.rate_version_id,
      collectionDate: tx.collectionDate,
      sourceRate,
      targetRate,
      litres,
      originalPayout: roundPayout(payout),
      targetPayout: calculation.targetPayout,
      previouslyCredited: calculation.previouslyCredited,
      amountToCredit: calculation.amountToCredit,
    });
  }

  snapshotRows.sort((a, b) => a.transactionId.localeCompare(b.transactionId));
  const previewHash = crypto.createHash('sha256')
    .update(JSON.stringify({
      cooperativeId: asId(cooperativeId),
      targetRateVersionId: asId(targetRateVersion._id),
      targetRate,
      startDate,
      endDate,
      rows: snapshotRows,
    }))
    .digest('hex');

  const sourceRateBreakdown = [...sourceBreakdown.values()]
    .map((bucket) => ({
      sourceRateVersionId: bucket.sourceRateVersionId,
      sourceRate: bucket.sourceRate,
      transactionCount: bucket.transactionCount,
      farmerCount: bucket.farmerIds.size,
      litres: bucket.litres,
      originalPayout: bucket.originalPayout,
      targetPayout: bucket.targetPayout,
      previouslyCredited: bucket.previouslyCredited,
      amountToCredit: bucket.amountToCredit,
    }))
    .sort((a, b) => a.sourceRate - b.sourceRate);

  const farmerCount = new Set(candidates.map((row) => asId(row.farmerId))).size;
  const summary = {
    transactionCount: transactions.length,
    underpaidTransactionCount,
    eligibleTransactionCount: candidates.length,
    farmerCount,
    totalLitres,
    originalPayout,
    targetPayout,
    previouslyCredited,
    amountToCredit: roundSum(candidates.reduce((sum, row) => sum + row.amountToCredit, 0)),
    excludedMissingRateCount,
    excludedInvalidTransactionCount,
    excludedMissingFarmerCount,
    skippedRateNotHigherCount,
    alreadyFullyCreditedCount,
    sourceRateBreakdown,
  };

  return { previewHash, summary, candidates };
};

const writeAudit = async ({ developerId, action, reconciliation, ipAddress, userAgent }) => {
  try {
    await AuditLog.create({
      developerId: mongoose.isValidObjectId(developerId) ? developerId : undefined,
      action,
      metadata: {
        reconciliationId: reconciliation._id,
        cooperativeId: reconciliation.cooperativeId,
        targetRateVersionId: reconciliation.targetRateVersionId,
        targetRate: reconciliation.targetRate,
        collectionStartDate: reconciliation.collectionStartDate,
        collectionEndDate: reconciliation.collectionEndDate,
        reason: reconciliation.reason,
        amountToCredit: reconciliation.previewSummary?.amountToCredit || 0,
        amountCredited: reconciliation.appliedSummary?.amountCredited || 0,
        developerId: String(developerId),
      },
      ipAddress,
      userAgent,
      timestamp: new Date(),
    });
  } catch (error) {
    logger.warn('Milk rate reconciliation audit log write failed', {
      error: error.message,
      reconciliationId: asId(reconciliation._id),
    });
  }
};

const getRates = async (cooperativeId) => {
  if (!mongoose.isValidObjectId(cooperativeId)) throw new Error('A valid cooperative is required');
  const cooperative = await Cooperative.findById(cooperativeId).select('_id').lean();
  if (!cooperative) throw new Error('Cooperative not found');

  return RateVersion.find({ cooperativeId: cooperative._id, type: 'milk' })
    .select('rate effective_date admin_id notes createdAt')
    .populate('admin_id', 'name')
    .sort({ effective_date: -1, _id: -1 })
    .lean();
};

const createPreview = async ({
  cooperativeId,
  targetRateVersionId,
  startDate,
  endDate,
  reason,
  developerId,
  ipAddress,
  userAgent,
}) => {
  const { cooperative, targetRateVersion, cleanReason } = await validateRequest({
    cooperativeId, targetRateVersionId, startDate, endDate, reason,
  });
  const snapshot = await buildSnapshot({
    cooperativeId: cooperative._id,
    targetRateVersion,
    startDate,
    endDate,
  });

  const reconciliation = await MilkRateReconciliation.create({
    cooperativeId: cooperative._id,
    targetRateVersionId: targetRateVersion._id,
    targetRate: Number(targetRateVersion.rate),
    targetEffectiveDate: targetRateVersion.effective_date,
    collectionStartDate: startDate,
    collectionEndDate: endDate,
    reason: cleanReason,
    previewHash: snapshot.previewHash,
    previewSummary: snapshot.summary,
    status: 'PREVIEWED',
    createdByDeveloperId: String(developerId),
    ipAddress,
    userAgent,
  });

  await writeAudit({
    developerId,
    action: 'MILK_RATE_RECONCILIATION_PREVIEWED',
    reconciliation,
    ipAddress,
    userAgent,
  });

  return reconciliation.toObject();
};

const applyFarmerGroup = async ({ reconciliation, farmerId, candidates, developerId }) => {
  const session = await mongoose.startSession();
  let result = null;

  try {
    await session.withTransaction(async () => {
      const farmer = await Farmer.findOne({
        _id: farmerId,
        cooperativeId: reconciliation.cooperativeId,
      }).session(session).lean();
      if (!farmer) throw new Error('Farmer no longer exists in the selected cooperative');

      const transactionIds = candidates.map((row) => row.transactionId);
      // Do not run parallel operations on the same MongoDB session.
      const transactions = await Transaction.find({
        _id: { $in: transactionIds },
        cooperativeId: reconciliation.cooperativeId,
        type: 'milk',
        status: 'completed',
      }).select('_id farmer_id litres payout rate_version_id collectionDate').session(session).lean();
      const priorItems = await MilkRateAdjustment.find({
        cooperativeId: reconciliation.cooperativeId,
        transactionId: { $in: transactionIds },
      }).select('transactionId amount').session(session).lean();

      const transactionsById = new Map(transactions.map((tx) => [asId(tx._id), tx]));
      const priorById = new Map();
      for (const item of priorItems) {
        const key = asId(item.transactionId);
        priorById.set(key, roundSum((priorById.get(key) || 0) + Number(item.amount || 0)));
      }

      const newItems = [];
      for (const candidate of candidates) {
        const tx = transactionsById.get(asId(candidate.transactionId));
        if (!tx || asId(tx.farmer_id) !== asId(farmerId)) {
          throw new Error('A previewed milk transaction is no longer available for this farmer');
        }
        const sourceChanged =
          asId(tx.rate_version_id) !== asId(candidate.sourceRateVersionId) ||
          tx.collectionDate !== candidate.collectionDate ||
          Number(tx.litres) !== candidate.litres ||
          roundPayout(tx.payout) !== candidate.originalPayout;
        if (sourceChanged) {
          throw new Error('A previewed milk transaction changed after preview; create a fresh reconciliation preview');
        }
        const calculation = calculateRemainingCredit({
          litres: tx.litres,
          sourceRate: candidate.sourceRate,
          targetRate: reconciliation.targetRate,
          originalPayout: tx.payout,
          previouslyCredited: priorById.get(asId(tx._id)) || 0,
        });
        if (!calculation.eligible) continue;

        newItems.push({
          cooperativeId: reconciliation.cooperativeId,
          reconciliationId: reconciliation._id,
          transactionId: tx._id,
          farmerId: farmer._id,
          targetRateVersionId: reconciliation.targetRateVersionId,
          sourceRateVersionId: candidate.sourceRateVersionId,
          sourceRate: candidate.sourceRate,
          targetRate: reconciliation.targetRate,
          litres: Number(tx.litres),
          originalPayout: roundPayout(tx.payout),
          targetPayout: calculation.targetPayout,
          previouslyCredited: calculation.previouslyCredited,
          amount: calculation.amountToCredit,
        });
      }

      if (!newItems.length) {
        result = {
          processed: false,
          adjustedTransactionCount: 0,
          litres: 0,
          amountCredited: 0,
        };
        return;
      }

      const amountCredited = roundSum(newItems.reduce((sum, item) => sum + item.amount, 0));
      const litres = roundSum(newItems.reduce((sum, item) => sum + item.litres, 0));
      const previousBalance = Number.isFinite(Number(farmer.currentBalance))
        ? Number(farmer.currentBalance)
        : 0;
      const newBalance = roundSum(previousBalance + amountCredited);
      const farmerSuffix = asId(farmer._id).slice(-8);
      const reconciliationSuffix = asId(reconciliation._id).slice(-12);

      const [ledgerEntry] = await Ledger.create([{
        cooperativeId: reconciliation.cooperativeId,
        farmerId: farmer._id,
        type: 'MANUAL_ADJUSTMENT',
        amount: amountCredited,
        runningBalance: newBalance,
        description: 'Milk rate reconciliation credit',
        reference: `MRR-${reconciliationSuffix}-${farmerSuffix}`,
        idempotencyKey: `milk-rate-reconciliation:${reconciliation._id}:${farmer._id}`,
        createdBySource: 'DEVELOPER',
        createdByDeveloperId: String(developerId),
        metadata: {
          source: 'MILK_RATE_RECONCILIATION',
          reconciliationId: asId(reconciliation._id),
          targetRateVersionId: asId(reconciliation.targetRateVersionId),
          targetRate: reconciliation.targetRate,
          collectionStartDate: reconciliation.collectionStartDate,
          collectionEndDate: reconciliation.collectionEndDate,
          reason: reconciliation.reason,
          transactionCount: newItems.length,
          litres,
        },
        timestamp: new Date(),
      }], { session, ordered: true });

      const balanceCondition = farmer.currentBalance === undefined
        ? { currentBalance: { $in: [null, 0] } }
        : { currentBalance: farmer.currentBalance };
      const priorFarmer = await updateFarmerBalance(
        farmer._id,
        newBalance,
        ledgerEntry._id,
        session,
        balanceCondition,
      );
      if (!priorFarmer) {
        const conflict = new Error('Farmer balance changed during reconciliation; this farmer group was not credited');
        conflict.code = 'FARMER_BALANCE_CONFLICT';
        throw conflict;
      }

      await MilkRateAdjustment.create(
        newItems.map((item) => ({ ...item, ledgerId: ledgerEntry._id })),
        { session, ordered: true },
      );

      result = {
        processed: true,
        adjustedTransactionCount: newItems.length,
        litres,
        amountCredited,
        ledgerId: ledgerEntry._id,
      };
    });

    return result || {
      processed: false,
      adjustedTransactionCount: 0,
      litres: 0,
      amountCredited: 0,
    };
  } finally {
    await session.endSession();
  }
};

const applyReconciliation = async ({ id, developerId, ipAddress, userAgent }) => {
  if (!mongoose.isValidObjectId(id)) throw new Error('Invalid reconciliation ID');
  // Ensure the transaction/version unique key exists even where production
  // disables automatic Mongoose index creation.
  await MilkRateAdjustment.createIndexes();
  const existing = await MilkRateReconciliation.findById(id);
  if (!existing) throw new Error('Milk rate reconciliation was not found');
  if (existing.status !== 'PREVIEWED') {
    const error = new Error(`This preview cannot be applied because its status is ${existing.status}`);
    error.statusCode = 409;
    throw error;
  }

  const claimed = await MilkRateReconciliation.findOneAndUpdate(
    { _id: existing._id, status: 'PREVIEWED' },
    {
      $set: {
        status: 'APPLYING',
        appliedByDeveloperId: String(developerId),
        appliedAt: new Date(),
        ipAddress,
        userAgent,
      },
    },
    { new: true },
  );
  if (!claimed) {
    const error = new Error('This reconciliation is already being applied or has already been used');
    error.statusCode = 409;
    throw error;
  }

  try {
    const targetRateVersion = await RateVersion.findOne({
      _id: claimed.targetRateVersionId,
      cooperativeId: claimed.cooperativeId,
      type: 'milk',
    }).lean();
    if (!targetRateVersion) throw new Error('Target rate version no longer exists');

    const snapshot = await buildSnapshot({
      cooperativeId: claimed.cooperativeId,
      targetRateVersion,
      startDate: claimed.collectionStartDate,
      endDate: claimed.collectionEndDate,
    });

    if (snapshot.previewHash !== claimed.previewHash) {
      await MilkRateReconciliation.updateOne(
        { _id: claimed._id },
        { $set: { status: 'STALE', finishedAt: new Date() } },
      );
      const stale = new Error('The underlying milk or adjustment data changed after preview. Create a fresh preview before applying.');
      stale.statusCode = 409;
      throw stale;
    }

    const groups = new Map();
    for (const candidate of snapshot.candidates) {
      const key = asId(candidate.farmerId);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(candidate);
    }

    const appliedSummary = {
      processedFarmerCount: 0,
      skippedFarmerCount: 0,
      failedFarmerCount: 0,
      adjustedTransactionCount: 0,
      litres: 0,
      amountCredited: 0,
    };
    const failedGroups = [];

    for (const [farmerId, candidates] of groups.entries()) {
      try {
        const groupResult = await applyFarmerGroup({
          reconciliation: claimed,
          farmerId,
          candidates,
          developerId,
        });
        if (groupResult.processed) {
          appliedSummary.processedFarmerCount += 1;
          appliedSummary.adjustedTransactionCount += groupResult.adjustedTransactionCount;
          appliedSummary.litres = roundSum(appliedSummary.litres + groupResult.litres);
          appliedSummary.amountCredited = roundSum(appliedSummary.amountCredited + groupResult.amountCredited);
        } else {
          appliedSummary.skippedFarmerCount += 1;
        }
      } catch (error) {
        appliedSummary.failedFarmerCount += 1;
        failedGroups.push({ farmerId, message: error.message });
        logger.error('Milk rate reconciliation farmer group failed', {
          reconciliationId: asId(claimed._id),
          farmerId,
          error: error.message,
        });
      }

      await MilkRateReconciliation.updateOne(
        { _id: claimed._id, status: 'APPLYING' },
        { $set: { appliedSummary, failedGroups } },
      );
    }

    const status = appliedSummary.failedFarmerCount === 0
      ? 'COMPLETED'
      : (appliedSummary.processedFarmerCount > 0 ? 'PARTIAL' : 'FAILED');
    const completed = await MilkRateReconciliation.findByIdAndUpdate(
      claimed._id,
      {
        $set: {
          status,
          appliedSummary,
          failedGroups,
          finishedAt: new Date(),
        },
      },
      { new: true },
    );

    await writeAudit({
      developerId,
      action: status === 'PARTIAL'
        ? 'MILK_RATE_RECONCILIATION_PARTIAL'
        : 'MILK_RATE_RECONCILIATION_APPLIED',
      reconciliation: completed,
      ipAddress,
      userAgent,
    });

    return completed.toObject();
  } catch (error) {
    await MilkRateReconciliation.updateOne(
      { _id: claimed._id, status: 'APPLYING' },
      { $set: { status: 'FAILED', finishedAt: new Date(), lastError: error.message } },
    );
    throw error;
  }
};

const listRuns = async ({ cooperativeId, limit = 20 } = {}) => {
  const query = {};
  if (cooperativeId) {
    if (!mongoose.isValidObjectId(cooperativeId)) throw new Error('Invalid cooperative ID');
    query.cooperativeId = cooperativeId;
  }
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 50);
  return MilkRateReconciliation.find(query)
    .populate('cooperativeId', 'name')
    .sort({ createdAt: -1, _id: -1 })
    .limit(safeLimit)
    .lean();
};

module.exports = {
  getRates,
  createPreview,
  applyReconciliation,
  listRuns,
  // Exported for focused service-level regression coverage of transactional writes.
  applyFarmerGroup,
};
