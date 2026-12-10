#!/usr/bin/env node
/**
 * Standalone SMS worker process.
 *
 * The web app normally starts the worker in-process (see scheduler/
 * smsWorkerScheduler). This entry point supports running delivery in a
 * dedicated process: `npm run worker`.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const logger = require('../utils/logger');
const { getInstance } = require('./smsWorker');

const worker = getInstance();
let shuttingDown = false;

const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, stopping SMS worker process`);
  try {
    await worker.stop();
  } catch (error) {
    logger.warn('SMS worker stop failed', { error: error.message });
  }
  try {
    await mongoose.disconnect();
  } catch (error) {
    logger.warn('MongoDB disconnect failed', { error: error.message });
  }
  process.exit(0);
};

const run = async () => {
  await connectDB();
  logger.info('MongoDB connected (SMS worker process)');
  await worker.start();
  logger.info('SMS worker process started');
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

run().catch(async (error) => {
  logger.error('SMS worker process failed to start', { error: error.message });
  try {
    await mongoose.disconnect();
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
