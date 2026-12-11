// services/runtimeHealthService.js
const mongoose = require('mongoose');
const OutboundSms = require('../models/OutboundSms');
const SmsGateway = require('../models/SmsGateway');
const SmsBalanceSnapshot = require('../models/SmsBalanceSnapshot');
const Transaction = require('../models/transaction');
const { getInstance } = require('../workers/smsWorker');
const { isSmsWorkerStarted } = require('../scheduler/smsWorkerScheduler');
const { getJobRecoveryStatus } = require('../scheduler/jobRecovery');

const STALE_QUEUE_MS = 10 * 60 * 1000;
const STALE_BALANCE_MS = 30 * 60 * 1000;

const overallStatus = (checks) => {
  if (checks.some((c) => c.status === 'critical')) return 'critical';
  if (checks.some((c) => c.status === 'warning')) return 'warning';
  return 'healthy';
};

/**
 * Backend runtime / operations health.
 *
 * This is deliberately separate from the cooperative KPI dashboard: it reports
 * process, database, queue, worker and provider signals rather than milk or
 * financial performance.
 */
const getRuntimeHealth = async (cooperativeId) => {
  const now = new Date();
  const checks = [];

  // ── Mongo connectivity and latency ─────────────────────────
  const readyState = mongoose.connection.readyState;
  let mongoLatencyMs = null;
  let mongoError = null;
  if (readyState === 1) {
    try {
      const started = Date.now();
      await mongoose.connection.db.admin().command({ ping: 1 });
      mongoLatencyMs = Date.now() - started;
    } catch (error) {
      mongoError = error.message;
    }
  }
  checks.push({
    name: 'mongodb',
    status: readyState !== 1 || mongoError ? 'critical' : mongoLatencyMs > 250 ? 'warning' : 'healthy',
    detail: mongoError || (readyState === 1 ? `${mongoLatencyMs}ms ping` : 'not connected'),
  });

  // ── SMS queue (cooperative scoped) ─────────────────────────
  const scope = cooperativeId ? { cooperativeId } : {};
  const queueRows = await OutboundSms.aggregate([
    { $match: scope },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
        oldestQueuedAt: { $min: '$createdAt' },
      },
    },
  ]);
  const queue = {};
  for (const row of queueRows) {
    queue[row._id] = { count: row.count, oldestQueuedAt: row.oldestQueuedAt };
  }
  const queued = queue.queued || { count: 0, oldestQueuedAt: null };
  const oldestQueuedAgeMs = queued.oldestQueuedAt
    ? now.getTime() - new Date(queued.oldestQueuedAt).getTime()
    : 0;
  const smsWorker = getInstance();
  const workerStatus = smsWorker.getStatus();
  const workerStarted = isSmsWorkerStarted();

  checks.push({
    name: 'sms_queue',
    status:
      oldestQueuedAgeMs > STALE_QUEUE_MS
        ? 'warning'
        : (queue.failed?.count || 0) > 50
          ? 'warning'
          : 'healthy',
    detail: `${queued.count} queued, oldest ${Math.round(oldestQueuedAgeMs / 1000)}s`,
  });

  // Worker only applies when the worker is enabled in this deployment.
  if (process.env.SMS_WORKER_ENABLED !== 'false') {
    checks.push({
      name: 'sms_worker',
      status: !workerStarted ? 'warning' : workerStatus.creditBlocked ? 'warning' : 'healthy',
      detail: !workerStarted
        ? 'worker not started'
        : workerStatus.creditBlocked
          ? 'provider credit blocked'
          : `${workerStatus.activeJobs} active job(s)`,
    });
  }

  // ── Gateway fleet (cooperative scoped) ─────────────────────
  const gatewayRows = await SmsGateway.aggregate([
    { $match: scope },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const gateways = {};
  for (const row of gatewayRows) gateways[row._id] = row.count;

  // ── Provider balance freshness ─────────────────────────────
  const latestBalance = await SmsBalanceSnapshot.findOne({ provider: 'celcom' })
    .sort({ checkedAt: -1 })
    .lean();
  const balanceAgeMs = latestBalance
    ? now.getTime() - new Date(latestBalance.checkedAt).getTime()
    : null;
  checks.push({
    name: 'sms_provider_balance',
    status:
      balanceAgeMs === null
        ? 'warning'
        : balanceAgeMs > STALE_BALANCE_MS
          ? 'warning'
          : Number(latestBalance.balance) < 100
            ? 'warning'
            : 'healthy',
    detail:
      latestBalance == null
        ? 'no balance snapshot'
        : `${latestBalance.balance} ${latestBalance.currency || 'KES'}, ${Math.round(balanceAgeMs / 1000)}s ago`,
  });

  // ── Job recovery scheduler ─────────────────────────────────
  const recovery = getJobRecoveryStatus();
  checks.push({
    name: 'job_recovery',
    status: recovery.lastError ? 'warning' : 'healthy',
    detail: recovery.lastError || (recovery.lastRunAt ? 'last run ok' : 'not run yet'),
  });

  // ── Recent failure rate (cooperative scoped) ───────────────
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const [recentTransactions, recentFailures] = await Promise.all([
    Transaction.countDocuments({
      ...(cooperativeId ? { cooperativeId } : {}),
      timestamp_server: { $gte: oneHourAgo },
    }),
    Transaction.countDocuments({
      ...(cooperativeId ? { cooperativeId } : {}),
      timestamp_server: { $gte: oneHourAgo },
      status: 'failed',
    }),
  ]);
  const attempts = recentTransactions + recentFailures;
  const errorRate = attempts > 0 ? (recentFailures / attempts) * 100 : 0;
  checks.push({
    name: 'transaction_failures',
    status: errorRate > 10 ? 'warning' : 'healthy',
    detail: `${recentFailures}/${attempts} attempts failed in the last hour`,
  });

  const memory = process.memoryUsage();

  return {
    asOf: now.toISOString(),
    status: overallStatus(checks),
    checks,
    mongo: {
      readyState,
      latencyMs: mongoLatencyMs,
    },
    process: {
      pid: process.pid,
      nodeVersion: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      memory: {
        rssMb: Math.round(memory.rss / 1024 / 1024),
        heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
      },
    },
    sms: {
      workerStarted,
      worker: workerStatus,
      queue,
      gateways,
      latestBalance: latestBalance
        ? {
            balance: latestBalance.balance,
            currency: latestBalance.currency,
            checkedAt: latestBalance.checkedAt,
          }
        : null,
    },
    jobRecovery: recovery,
    recentTransactions: {
      attempts,
      failures: recentFailures,
      errorRatePercent: Number(errorRate.toFixed(2)),
    },
  };
};

module.exports = { getRuntimeHealth };
