#!/usr/bin/env node
/**
 * Batch 7 safe index migration (dashboard, analytics, reports, runtime).
 *
 * Usage:
 *   node scripts/migrations/2026-12-batch7-scale-indexes.js           # dry run
 *   node scripts/migrations/2026-12-batch7-scale-indexes.js --apply
 *
 * Safe properties:
 *  - Only creates missing indexes; never drops or rebuilds existing ones.
 *  - No business documents are modified or deleted.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const DB_URL = process.env.DB_URL;

if (!DB_URL) {
  console.error('DB_URL is not configured');
  process.exit(1);
}

const log = (...args) => console.log('[batch7-migration]', ...args);

const createIfMissing = async (collection, keys, options) => {
  const existing = await collection.indexes();
  if (existing.some((idx) => idx.name === options.name)) {
    log(`Index ${collection.collectionName}.${options.name} already exists`);
    return;
  }
  log(
    `${APPLY ? 'Creating' : 'Would create'} index ${collection.collectionName}.${options.name}`
  );
  if (APPLY) await collection.createIndex(keys, options);
};

const run = async () => {
  await mongoose.connect(DB_URL);
  const db = mongoose.connection.db;
  log(`Connected. Mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);

  const transactions = db.collection('transactions');
  await createIfMissing(
    transactions,
    { cooperativeId: 1, type: 1, status: 1, timestamp_server: -1 },
    { name: 'cooperativeId_1_type_1_status_1_timestamp_server_-1' }
  );
  await createIfMissing(
    transactions,
    { cooperativeId: 1, type: 1, status: 1, collectionDate: 1 },
    { name: 'cooperativeId_1_type_1_status_1_collectionDate_1' }
  );
  await createIfMissing(
    transactions,
    { cooperativeId: 1, type: 1, status: 1, zone: 1, timestamp_server: -1 },
    { name: 'cooperativeId_1_type_1_status_1_zone_1_timestamp_server_-1' }
  );
  await createIfMissing(
    transactions,
    { device_id: 1, timestamp_server: -1 },
    { name: 'device_id_1_timestamp_server_-1' }
  );

  const ledgers = db.collection('ledgers');
  await createIfMissing(
    ledgers,
    { cooperativeId: 1, timestamp: -1 },
    { name: 'cooperativeId_1_timestamp_-1' }
  );
  await createIfMissing(
    ledgers,
    { cooperativeId: 1, type: 1, timestamp: -1 },
    { name: 'cooperativeId_1_type_1_timestamp_-1' }
  );

  log('Done');
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error('[batch7-migration] failed:', error.message);
  try {
    await mongoose.disconnect();
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
