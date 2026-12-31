const mongoose = require('mongoose');
const crypto = require('crypto');
const OutboundSms = require('../models/OutboundSms');
const SmsGateway = require('../models/SmsGateway');
const Cooperative = require('../models/cooperative');
const Counter = require('../models/counter');
const smsConfig = require('../config/smsConfig');
const { normalizePhone } = require('../utils/phoneUtils');
const logger = require('../utils/logger');
const SMS_PRIORITY = require('../constants/smsPriorities');
const { ensureCooperativeSmsDefaults } = require('./cooperativeSmsMigration');

const PROCESSING_TIMEOUT_MINUTES = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function generateFallbackIdempotencyKey() {
  return `fallback_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
}

function maskPhone(phone) {
  if (!phone || phone.length < 6) return phone;
  return `${phone.substring(0, 7)}****${phone.substring(phone.length - 2)}`;
}

// ─── Queue SMS ──────────────────────────────────────────────
const queueSMS = async ({
  to,
  message,
  from,
  type = 'general',
  priority = SMS_PRIORITY.GENERAL,
  cooperativeId,
  farmerId,
  maxRetries = smsConfig.MAX_RETRIES || 3,
  metadata = {},
  expiresAt = null,
  idempotencyKey = null,
  session = null,
}) => {
  if (!to || !message) throw new Error('Phone number and message are required');
  if (!cooperativeId) throw new Error('cooperativeId is required');

  await ensureCooperativeSmsDefaults();

  let cooperativeQuery = Cooperative.findById(cooperativeId).select('smsEnabled name');
  if (session) cooperativeQuery = cooperativeQuery.session(session);
  const cooperative = await cooperativeQuery.lean();
  if (!cooperative) throw new Error('Cooperative not found');
  if (cooperative.smsEnabled === false) {
    const disabled = new Error('SMS is disabled for this cooperative');
    disabled.code = 'SMS_DISABLED';
    throw disabled;
  }

  if (!idempotencyKey) {
    idempotencyKey = generateFallbackIdempotencyKey();
  }

  try {
    let existingQuery = OutboundSms.findOne({ cooperativeId, idempotencyKey });
    if (session) existingQuery = existingQuery.session(session);
    const existing = await existingQuery;
    if (existing) {
      logger.info('Duplicate SMS prevented', { idempotencyKey, jobId: existing._id });
      return { jobId: existing._id, queued: true, duplicate: true };
    }

    const normalizedPhone = normalizePhone(to);
    const job = new OutboundSms({
      phone: normalizedPhone,
      message,
      from: from || process.env.CELCOM_SENDER_ID || process.env.SMS_SENDER || 'JOMUGITAGRI',
      type,
      priority,
      cooperativeId,
      farmerId,
      maxRetries,
      metadata,
      expiresAt,
      idempotencyKey,
      status: 'queued',
      deliveryRoute: 'celcom',
    });

    await job.save(session ? { session } : {});
    logger.info('SMS job queued', {
      jobId: job._id,
      phone: maskPhone(normalizedPhone),
      type,
      idempotencyKey,
    });
    return { jobId: job._id, queued: true, duplicate: false };
  } catch (error) {
    if (error.code === 11000) {
      let duplicateQuery = OutboundSms.findOne({ cooperativeId, idempotencyKey });
      if (session) duplicateQuery = duplicateQuery.session(session);
      const existing = await duplicateQuery;
      if (existing) {
        logger.info('Duplicate SMS prevented (race condition)', { idempotencyKey });
        return { jobId: existing._id, queued: true, duplicate: true };
      }
    }
    throw error;
  }
};

// ─── Claim jobs (device gateway path) ───────────────────────
const claimJobs = async (gatewayId, limit = 10) => {
  if (process.env.SMS_GATEWAY_ENABLED !== 'true') {
    throw new Error('SMS gateway is disabled');
  }

  const gateway = await SmsGateway
    .findOne({ gatewayId })
    .select('_id cooperativeId')
    .lean();

  if (!gateway) throw new Error('Gateway not found');

  const claimed = [];
  const now = new Date();

  while (claimed.length < limit) {
    const filter = {
      cooperativeId: gateway.cooperativeId,
      status: 'queued',
      deliveryRoute: 'gateway',
      $and: [
        {
          $or: [
            { nextRetryAt: null },
            { nextRetryAt: { $exists: false } },
            { nextRetryAt: { $lte: now } },
          ],
        },
        {
          $or: [
            { expiresAt: null },
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: now } },
          ],
        },
      ],
    };

    const job = await OutboundSms.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'processing',
          gatewayId: gateway._id,
          processingStartedAt: now,
          updatedAt: now,
        },
      },
      {
        sort: { priority: -1, createdAt: 1 },
        returnDocument: 'after',
      }
    );

    if (!job) break;
    claimed.push(job);
  }

  return claimed;
};

/**
 * Claim for direct Celcom worker.
 * ONLY status: 'queued'. Never claims unknown.
 * Stuck processing is handled by recoverStuckJobs first.
 */
const claimJobsForWorker = async (limit = 50) => {
  const claimed = [];
  const now = new Date();

  while (claimed.length < limit) {
    const filter = {
      status: 'queued',
      $or: [
        { deliveryRoute: 'celcom' },
        { deliveryRoute: { $exists: false } },
        { deliveryRoute: null },
      ],
      $and: [
        {
          $or: [
            { nextRetryAt: null },
            { nextRetryAt: { $exists: false } },
            { nextRetryAt: { $lte: now } },
          ],
        },
        {
          $or: [
            { expiresAt: null },
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: now } },
          ],
        },
      ],
    };

    const job = await OutboundSms.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'processing',
          processingStartedAt: now,
          updatedAt: now,
        },
      },
      {
        sort: { priority: -1, createdAt: 1 },
        returnDocument: 'after',
      }
    );

    if (!job) break;
    claimed.push(job);
  }

  if (claimed.length > 0) {
    logger.info(`Worker claimed ${claimed.length} jobs`, {
      jobIds: claimed.map((j) => j._id.toString()).slice(0, 5),
    });
  }

  return claimed;
};

// ─── Mark sent (conditional) ────────────────────────────────
const markSent = async (jobId, gatewayId, providerResponse = {}) => {
  const filter = {
    _id: jobId,
    status: 'processing',
    $or: [
      { providerMessageId: null },
      { providerMessageId: { $exists: false } },
    ],
  };
  if (gatewayId) filter.gatewayId = gatewayId;

  const update = {
    status: 'sent',
    sentAt: new Date(),
    providerResponse,
    updatedAt: new Date(),
  };

  if (providerResponse && providerResponse.providerMessageId) {
    update.providerMessageId = String(providerResponse.providerMessageId);
  }

  const job = await OutboundSms.findOneAndUpdate(
    filter,
    { $set: update },
    { returnDocument: 'after' }
  );

  if (!job) {
    logger.warn('markSent skipped – not processing or already has providerMessageId', {
      jobId,
    });
    return null;
  }

  logger.info('SMS job marked sent', {
    jobId,
    providerMessageId: job.providerMessageId,
  });
  return job;
};

// ─── Mark unknown (conditional) ─────────────────────────────
const markUnknown = async (jobId, details = {}) => {
  const update = {
    status: 'unknown',
    updatedAt: new Date(),
    error: details.error || 'Provider outcome unknown',
  };
  if (details.providerMessageId) {
    update.providerMessageId = String(details.providerMessageId);
  }
  if (details.errorCode) {
    update.errorCode = details.errorCode;
  }

  const job = await OutboundSms.findOneAndUpdate(
    {
      _id: jobId,
      status: { $in: ['processing', 'queued'] },
    },
    { $set: update },
    { returnDocument: 'after' }
  );

  if (job) {
    logger.warn('SMS job marked unknown', {
      jobId,
      providerMessageId: details.providerMessageId,
      reason: details.reason || details.errorCode,
    });
  }
  return job;
};

// ─── Mark failed (retry OPT-IN only) ────────────────────────
const markFailed = async (jobId, gatewayId, error, meta = {}) => {
  const filter = gatewayId
    ? { _id: jobId, gatewayId, status: { $in: ['processing', 'queued'] } }
    : { _id: jobId, status: { $in: ['processing', 'queued'] } };

  const retryable = meta.retryable === true;

  const update = {
    $inc: { retryCount: 1 },
    $set: {
      error: typeof error === 'string' ? error : (error?.message || String(error)),
      errorCode: meta.errorCode || null,               // store machine-readable code
      providerResponse: meta.providerResponse || null,
      updatedAt: new Date(),
      ...(meta.nextRetryAt ? { nextRetryAt: meta.nextRetryAt } : {}),
    },
  };

  const job = await OutboundSms.findOneAndUpdate(
    filter,
    update,
    { returnDocument: 'after' }
  );

  if (!job) {
    logger.warn('markFailed skipped – job not in processing/queued', { jobId });
    return null;
  }

  const canRetry = retryable && job.retryCount < job.maxRetries;
  const finalUpdate = { updatedAt: new Date() };

  if (canRetry) {
    // If nextRetryAt was already set via meta, keep it; otherwise use delay config
    if (!job.nextRetryAt) {
      const delaySeconds =
        (smsConfig.RETRY_DELAYS && smsConfig.RETRY_DELAYS[job.retryCount - 1]) || 300;
      finalUpdate.nextRetryAt = new Date(Date.now() + delaySeconds * 1000);
    }
    finalUpdate.status = 'queued';
    logger.info('SMS retry scheduled', {
      jobId,
      retryCount: job.retryCount,
      nextRetryAt: finalUpdate.nextRetryAt || job.nextRetryAt,
    });
  } else {
    finalUpdate.status = 'failed';
    finalUpdate.failedAt = new Date();
    logger.warn('SMS permanently failed', {
      jobId,
      retryCount: job.retryCount,
      error: job.error,
      errorCode: job.errorCode,
    });
  }

  return OutboundSms.findOneAndUpdate(
    { _id: job._id, status: { $in: ['processing', 'queued'] } },
    { $set: finalUpdate },
    { returnDocument: 'after' }
  );
};

// ─── Recover stuck jobs (SAFE version) ──────────────────────
const recoverStuckJobs = async (olderThanMinutes = PROCESSING_TIMEOUT_MINUTES) => {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);

  // SAFETY: For any stuck processing job, we do NOT know if Celcom accepted it.
  // Therefore we mark them as UNKNOWN, not queued.
  // This prevents duplicates when the provider boundary was crossed.
  const result = await OutboundSms.updateMany(
    {
      status: 'processing',
      processingStartedAt: { $lte: cutoff },
    },
    {
      $set: {
        status: 'unknown',
        updatedAt: new Date(),
        error: 'Stuck in processing – outcome unknown, needs reconciliation',
      },
    }
  );

  if (result.modifiedCount) {
    logger.warn('Recovered stuck jobs to UNKNOWN (safe – no auto-retry)', {
      count: result.modifiedCount,
    });
  }

  return {
    markedUnknown: result.modifiedCount,
  };
};

// ─── Recover low-credit jobs ────────────────────────────────
const recoverLowCreditJobs = async () => {
  const now = new Date();

  const result = await OutboundSms.updateMany(
    {
      status: 'failed',
      'metadata.purgeDisposition': { $exists: false },
      $and: [
        {
          $or: [
            { providerMessageId: { $exists: false } },
            { providerMessageId: null },
          ],
        },
        {
          $or: [
            { errorCode: 'insufficient_credits' },
            { error: /low credit/i },
            { error: /low bulk credits/i },
            { 'providerResponse.responseCode': 402 },
            { 'providerResponse.responseCode': '402' },
            { 'providerResponse.responseCode': 1004 },
            { 'providerResponse.responseCode': '1004' },
          ],
        },
        {
          $or: [
            { nextRetryAt: null },
            { nextRetryAt: { $lte: now } },
            { nextRetryAt: { $exists: false } },
          ],
        },
      ],
    },
    {
      $set: {
        status: 'queued',
        deliveryRoute: 'celcom',
        retryCount: 0,
        nextRetryAt: null,
        gatewayId: null,
        processingStartedAt: null,
        error: null,
        errorCode: null,
        failedAt: null,
        updatedAt: now,
      },
      $unset: {
        providerResponse: '',
      },
    }
  );

  if (result.modifiedCount > 0) {
    logger.info('Recovered low-credit SMS jobs', { count: result.modifiedCount });
  }

  return result.modifiedCount;
};

// ─── Admin retry (definitive failures only) ─────────────────
const retryFailedJob = async (jobId, cooperativeId = null) => {
  const filter = {
    _id: jobId,
    status: 'failed',
    // A retained job linked to a purged transaction is historical evidence, not retryable work.
    'metadata.purgeDisposition': { $exists: false },
    // Never replay a job that may have reached the provider.
    $or: [
      { providerMessageId: null },
      { providerMessageId: { $exists: false } },
    ],
  };
  if (cooperativeId) filter.cooperativeId = cooperativeId;

  const job = await OutboundSms.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'queued',
        retryCount: 0,
        nextRetryAt: null,
        processingStartedAt: null,
        error: null,
        errorCode: null,
        failedAt: null,
        updatedAt: new Date(),
      },
      $unset: { providerResponse: '' },
    },
    { returnDocument: 'after' }
  );

  if (!job) {
    const existing = await OutboundSms.findOne({
      _id: jobId,
      ...(cooperativeId ? { cooperativeId } : {}),
    }).lean();
    if (!existing) throw new Error('SMS job not found');
    if (existing.metadata?.purgeDisposition) {
      throw new Error('SMS job is retained as historical evidence for a purged milk transaction and cannot be retried');
    }
    if (existing.status === 'unknown') {
      throw new Error('SMS outcome is unknown; reconcile with the provider instead of retrying');
    }
    throw new Error(`SMS job is ${existing.status}; only definitive failures can be retried`);
  }

  logger.info('SMS job retried by admin', { jobId, cooperativeId });
  return job;
};

// ─── Defer without failure accounting ───────────────────────
// Used when the worker could not acquire a send slot or otherwise must wait
// before contacting the provider. The job was never sent, so this does not
// consume a retry.
const deferJob = async (jobId, delayMs = 1000, reason = 'Deferred') => {
  return OutboundSms.findOneAndUpdate(
    { _id: jobId, status: 'processing' },
    {
      $set: {
        status: 'queued',
        processingStartedAt: null,
        nextRetryAt: new Date(Date.now() + Math.max(0, delayMs)),
        error: reason,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
};

// ─── Distributed provider send-rate slot ────────────────────
// Multiple app replicas or worker processes share the provider account, so a
// process-local token bucket is not enough. Each send consumes one slot from a
// per-second counter document; the TTL index removes old windows automatically.
const acquireSendSlot = async (limitPerSecond = smsConfig.rateLimitPerSecond || 1) => {
  const limit = Math.max(1, parseInt(limitPerSecond, 10) || 1);
  const maxWaitMs = 5000;
  const startedAt = Date.now();

  while (Date.now() - startedAt < maxWaitMs) {
    const second = Math.floor(Date.now() / 1000);
    const bucketId = `sms_rate:${second}`;
    let counter;
    try {
      counter = await Counter.findOneAndUpdate(
        { _id: bucketId },
        {
          $inc: { sequence: 1 },
          $setOnInsert: { expiresAt: new Date(second * 1000 + 120000) },
        },
        { upsert: true, new: true }
      );
    } catch (error) {
      if (error.code === 11000) continue; // concurrent upsert; next loop sees the doc
      throw error;
    }

    if (counter.sequence <= limit) return true;
    await sleep(1000 - (Date.now() % 1000) + 10);
  }

  logger.warn('SMS send slot not acquired before timeout', { limit });
  return false;
};

// ─── Get job status ─────────────────────────────────────────
const getJobStatus = async (jobId) => {
  const job = await OutboundSms.findById(jobId).select(
    '-providerResponse.raw -metadata'
  );
  if (!job) throw new Error('Job not found');
  return {
    jobId: job._id,
    status: job.status,
    phone: job.phone,
    type: job.type,
    retryCount: job.retryCount,
    maxRetries: job.maxRetries,
    providerMessageId: job.providerMessageId || null,
    error: job.error || null,
    errorCode: job.errorCode || null,
    createdAt: job.createdAt,
    sentAt: job.sentAt || null,
    failedAt: job.failedAt || null,
    nextRetryAt: job.nextRetryAt || null,
  };
};

// ─── Public API ─────────────────────────────────────────────
const sendSMS = async ({
  to,
  message,
  from,
  type = 'general',
  cooperativeId,
  farmerId,
  priority = SMS_PRIORITY.GENERAL,
  idempotencyKey = null,
  metadata = {},
}) => {
  if (!cooperativeId) throw new Error('cooperativeId required');
  return queueSMS({
    to,
    message,
    from,
    type,
    cooperativeId,
    farmerId,
    priority,
    idempotencyKey,
    metadata,
  });
};

const sendMonthlyMilkSummary = async (
  farmerPhone,
  farmerName,
  litresDelivered,
  totalPayout,
  totalDeductions,
  cooperativeId,
  options = {}
) => {
  if (!cooperativeId) throw new Error('cooperativeId required');

  const {
    farmerId = null,
    idempotencyKey = null,
    metadata = {},
    period = '',
  } = options || {};
  const litres = Number(litresDelivered);
  const payout = Number(totalPayout);
  const deductions = Number(totalDeductions);
  const netPayout = payout - deductions;

  const periodMatch = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(period));
  const periodLabel = periodMatch
    ? new Intl.DateTimeFormat('en-KE', { month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(Number(periodMatch[1]), Number(periodMatch[2]) - 1, 1)))
    : (period || 'monthly');

  const message = `Hello ${farmerName || 'Farmer'}, your ${periodLabel} milk summary: ${litres.toFixed(2)} L delivered. Payout KES ${payout.toFixed(2)}; deductions KES ${deductions.toFixed(2)}; net KES ${netPayout.toFixed(2)}. Thank you.`;

  return queueSMS({
    to: farmerPhone,
    message,
    type: 'monthly_summary',
    cooperativeId,
    farmerId,
    idempotencyKey,
    metadata: { ...metadata, period },
    priority: SMS_PRIORITY.MONTHLY_SUMMARY,
  });
};

const sendFeedTransactionNotification = async ({
  farmerPhone,
  farmerName,
  productName,
  quantity,
  pricePerUnit,
  totalCost,
  cooperativeName,
  newBalance,
  cooperativeId,
  farmerId = null,
  idempotencyKey = null,
  feedAccountingModel = null,
  walletUnchanged = null,
  outstandingFeedDebt = null,
  recoveryPeriodLabel = null,
  metadata = {},
}) => {
  if (!cooperativeId) throw new Error('cooperativeId required');

  const isLegacyWalletDebit = feedAccountingModel === 'LEGACY_WALLET_DEBIT';
  const deferredDebt =
    !isLegacyWalletDebit &&
    (feedAccountingModel === 'DEFERRED_DEBT' || walletUnchanged === true || outstandingFeedDebt != null);
  const debtAmount = Number(outstandingFeedDebt != null ? outstandingFeedDebt : totalCost) || 0;
  const recoveryLabel = recoveryPeriodLabel || 'next milk settlement';
  const total = Number(totalCost || 0).toLocaleString('en-KE');
  const price = Number(pricePerUnit || 0).toLocaleString('en-KE');
  const wallet = Number(newBalance || 0).toLocaleString('en-KE');

  const message = deferredDebt
    ? `Dear ${farmerName}, You bought ${quantity} units of ${productName} @ KES ${price}/unit. Total: KES ${total}. Wallet unchanged: KES ${wallet}. Outstanding feed debt: KES ${debtAmount.toLocaleString('en-KE')}; recover in ${recoveryLabel} milk settlement. ${cooperativeName || 'Cooperative'}`
    : `Dear ${farmerName}, You bought ${quantity} units of ${productName} @ ${pricePerUnit}/unit. Total: ${totalCost}. Balance: ${newBalance}. ${cooperativeName || 'Cooperative'}`;

  return queueSMS({
    to: farmerPhone,
    message,
    type: 'feed_purchase',
    cooperativeId,
    farmerId,
    idempotencyKey,
    metadata: {
      ...metadata,
      feedAccountingModel: deferredDebt ? 'DEFERRED_DEBT' : (feedAccountingModel || 'LEGACY_WALLET_DEBIT'),
      ...(deferredDebt ? { outstandingFeedDebt: debtAmount, recoveryPeriodLabel: recoveryLabel } : {}),
    },
    priority: SMS_PRIORITY.FEED_PURCHASE,
  });
};

module.exports = {
  queueSMS,
  claimJobs,
  claimJobsForWorker,
  recoverLowCreditJobs,
  markSent,
  markUnknown,
  markFailed,
  recoverStuckJobs,
  retryFailedJob,
  acquireSendSlot,
  deferJob,
  getJobStatus,
  sendSMS,
  sendMonthlyMilkSummary,
  sendFeedTransactionNotification,
};