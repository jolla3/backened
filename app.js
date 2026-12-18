require('dotenv').config();
const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const { initWebSocket } = require('./websocket');
const connectDB = require('./config/db');
const routes = require('./routes');
const errorMiddleware = require('./middlewares/errorMiddleware');
const correlationMiddleware = require('./middlewares/correlationMiddleware');
const logger = require('./utils/logger');
const config = require('./config');
const smsService = require('./services/smsService');
const { startSmsWorker, stopSmsWorker } = require('./scheduler/smsWorkerScheduler');
const { runStartupTask } = require('./utils/startupTask');
const { ensureCooperativeSmsDefaults } = require('./services/cooperativeSmsMigration');

const app = express();
const server = http.createServer(app);

initWebSocket(server);

app.use(cors({
  origin(origin, callback) {
    // Allow non-browser clients (Android gateway/POS, curl, server-to-server)
    if (!origin) return callback(null, true);
    if (config.CORS_ORIGINS.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-device-id', 'x-gateway-id', 'x-developer-key', 'x-request-id'],
  credentials: false,
  maxAge: 600
}));
app.set('trust proxy', 1);
app.use(helmet());
app.use(compression());
// Import previews upload a bounded base64 workbook. This parser runs first and
// marks the request body as parsed, so the global 1mb parser does not re-read it.
app.use('/api/imports', express.json({ limit: '9mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(correlationMiddleware);

app.use('/api', routes);
app.use(errorMiddleware);

const PORT = config.PORT || 3000;
const DEFAULT_SMS_RECOVERY_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SMS_WORKER_STARTUP_TIMEOUT_MS = 10_000;

let shuttingDown = false;
let smsStartupTask = null;

const getStartupTimeoutMs = (envName, fallbackMs) => {
  const configured = process.env[envName];
  if (configured == null || configured.trim() === '') return fallbackMs;

  const parsed = Number(configured);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    logger.warn(`Invalid ${envName}; using the default startup timeout`, {
      configuredValue: configured,
      fallbackMs
    });
    return fallbackMs;
  }

  return parsed;
};

/**
 * Recover low-credit jobs and initialize the SMS worker after the HTTP listener
 * is accepting traffic. Each stage is bounded and independently observable.
 *
 * The SMS_WORKER_ENABLED gate is kept backward-compatible: only an explicit
 * "false" disables the existing worker on this service.
 */
const initializeSmsRuntime = async () => {
  const smsDefaults = await runStartupTask({
    name: 'Cooperative SMS defaults migration',
    timeoutMs: getStartupTimeoutMs(
      'SMS_DEFAULTS_MIGRATION_STARTUP_TIMEOUT_MS',
      DEFAULT_SMS_RECOVERY_STARTUP_TIMEOUT_MS
    ),
    logger,
    task: () => ensureCooperativeSmsDefaults()
  });

  if (!smsDefaults.ok) {
    logger.error('Cooperative SMS defaults migration did not complete; SMS queue requests will retry it before sending', {
      timedOut: Boolean(smsDefaults.timedOut)
    });
  }

  if (process.env.SMS_WORKER_ENABLED === 'false') {
    logger.info('SMS worker disabled by SMS_WORKER_ENABLED=false');
    return;
  }

  const recovery = await runStartupTask({
    name: 'SMS low-credit recovery',
    timeoutMs: getStartupTimeoutMs(
      'SMS_RECOVERY_STARTUP_TIMEOUT_MS',
      DEFAULT_SMS_RECOVERY_STARTUP_TIMEOUT_MS
    ),
    logger,
    task: async () => {
      const recoveredCount = await smsService.recoverLowCreditJobs();
      if (recoveredCount > 0) {
        logger.info('Requeued low-credit SMS jobs for Celcom', {
          count: recoveredCount
        });
      }
      return recoveredCount;
    }
  });

  if (!recovery.ok) {
    logger.error('SMS worker initialization skipped because low-credit recovery did not complete', {
      timedOut: Boolean(recovery.timedOut)
    });
    return;
  }

  if (shuttingDown) {
    logger.info('SMS worker initialization skipped because shutdown has started');
    return;
  }

  const worker = await runStartupTask({
    name: 'SMS worker initialization',
    timeoutMs: getStartupTimeoutMs(
      'SMS_WORKER_STARTUP_TIMEOUT_MS',
      DEFAULT_SMS_WORKER_STARTUP_TIMEOUT_MS
    ),
    logger,
    task: () => startSmsWorker()
  });

  if (!worker.ok) return;

  logger.info('SMS runtime initialization completed');
};

const startServer = async () => {
  try {
    // MongoDB is required for API correctness. Do not accept traffic until it
    // is connected, but do not make optional SMS startup a listener dependency.
    await connectDB();
    logger.info('MongoDB connected; starting HTTP listener');

    server.listen(PORT, () => {
      logger.info(`Server started on port ${PORT}`);

      // Run optional SMS recovery/worker startup after the listener is live.
      // Keep the promise tracked for graceful shutdown and catch any supervisor
      // failure so background initialization cannot become an unhandled rejection.
      smsStartupTask = initializeSmsRuntime().catch((error) => {
        logger.error('SMS startup supervisor failed unexpectedly', {
          error: error.message,
          stack: error.stack
        });
      });
    });
  } catch (error) {
    logger.error('Failed to start server because the required database connection failed', {
      error: error.message,
      stack: error.stack
    });
    process.exit(1);
  }
};

const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down gracefully`);

  // Stop accepting new traffic before draining background work and dependencies.
  try {
    await new Promise((resolve) => server.close(resolve));
    logger.info('HTTP server closed');
  } catch (error) {
    logger.warn('Error closing HTTP server', { error: error.message });
  }

  // Wait for the bounded startup supervisor to settle. It checks shuttingDown
  // between recovery and worker initialization, preventing a late worker start.
  if (smsStartupTask) {
    try {
      await smsStartupTask;
    } catch (error) {
      logger.warn('Error waiting for SMS startup task during shutdown', {
        error: error.message
      });
    }
  }

  try {
    await stopSmsWorker();
    logger.info('SMS worker stopped');
  } catch (error) {
    logger.warn('Error stopping SMS worker', { error: error.message });
  }

  try {
    await mongoose.disconnect();
    logger.info('MongoDB connection closed');
  } catch (error) {
    logger.warn('Error closing MongoDB connection', { error: error.message });
  }

  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer();

module.exports = { app, server };
