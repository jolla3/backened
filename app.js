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

// const { startJobRecovery } = require('./scheduler/jobRecovery');
const { startSmsWorker, stopSmsWorker } = require('./scheduler/smsWorkerScheduler');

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

const startServer = async () => {
  try {
    await connectDB();
    logger.info('MongoDB connected');

    // // Optional: stuck job recovery for other job types
    // if (typeof startJobRecovery === 'function') {
    //   startJobRecovery();
    // }

    const smsWorkerEnabled = process.env.SMS_WORKER_ENABLED !== 'false';
    if (smsWorkerEnabled) {
      // Requeue known low-credit unknowns onto celcom route (once at boot)
      try {
        const n = await smsService.recoverLowCreditJobs();
        if (n > 0) {
          logger.info(`Requeued ${n} low-credit SMS job(s) for Celcom`);
        }
      } catch (e) {
        logger.warn('recoverLowCreditJobs failed at startup', { error: e.message });
      }

      await startSmsWorker();
      logger.info('SMS worker started (Celcom deliveryRoute only)');
    } else {
      logger.info('SMS worker disabled by SMS_WORKER_ENABLED=false');
    }

    server.listen(PORT, () => {
      logger.info(`Server started on port ${PORT}`);
    });
  } catch (error) {
    logger.error('Failed to start server', { error: error.message });
    process.exit(1);
  }
};

startServer();

let shuttingDown = false;

const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down gracefully`);

  // Order matters: stop accepting HTTP work, drain the SMS worker (it may be
  // mid-provider call), then close Mongo so no write is cut off.
  try {
    await new Promise((resolve) => server.close(resolve));
    logger.info('HTTP server closed');
  } catch (e) {
    logger.warn('Error closing HTTP server', { error: e.message });
  }

  try {
    await stopSmsWorker();
  } catch (e) {
    logger.warn('Error stopping SMS worker', { error: e.message });
  }

  try {
    await mongoose.disconnect();
    logger.info('MongoDB connection closed');
  } catch (e) {
    logger.warn('Error closing MongoDB connection', { error: e.message });
  }

  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = { app, server };