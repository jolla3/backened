#!/usr/bin/env node
/**
 * Batch 3 safe index/data migration (POS, devices, offline sync).
 *
 * Usage:
 *   node scripts/migrations/2026-12-batch3-pos-devices.js           # dry run
 *   node scripts/migrations/2026-12-batch3-pos-devices.js --apply
 *
 * Safe properties:
 *  - Never drops data.
 *  - Cooperative-scoped idempotency index is created only when duplicate
 *    keys within a single cooperative are absent.
 *  - Idempotent: existing indexes/values are left untouched.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const DB_URL = process.env.DB_URL;

if (!DB_URL) {
  console.error('DB_URL is not configured');
  process.exit(1);
}

const log = (...args) => console.log('[batch3-migration]', ...args);

const indexExists = async (collection, name) => {
  const indexes = await collection.indexes();
  return indexes.some((idx) => idx.name === name);
};

const dropIfExists = async (collection, name) => {
  if (!(await indexExists(collection, name))) return false;
  log(`${APPLY ? 'Dropping' : 'Would drop'} index ${collection.collectionName}.${name}`);
  if (APPLY) await collection.dropIndex(name);
  return true;
};

const createIfMissing = async (collection, keys, options) => {
  if (await indexExists(collection, options.name)) {
    log(`Index ${collection.collectionName}.${options.name} already exists`);
    return;
  }
  log(`${APPLY ? 'Creating' : 'Would create'} index ${collection.collectionName}.${options.name}`);
  if (APPLY) await collection.createIndex(keys, options);
};

const run = async () => {
  await mongoose.connect(DB_URL);
  const db = mongoose.connection.db;
  log(`Connected. Mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);

  // ── Transactions: global idempotency key -> cooperative-scoped ──
  const transactions = db.collection('transactions');
  await dropIfExists(transactions, 'idempotency_key_1');

  const duplicateKeys = await transactions
    .aggregate([
      { $match: { idempotency_key: { $type: 'string', $gt: '' } } },
      {
        $group: {
          _id: { cooperativeId: '$cooperativeId', idempotency_key: '$idempotency_key' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 20 },
    ])
    .toArray();

  if (duplicateKeys.length) {
    log(
      `WARNING: ${duplicateKeys.length} duplicate cooperative/idempotency_key groups found. ` +
        'Resolve them before creating the unique index.'
    );
  } else {
    await createIfMissing(
      transactions,
      { cooperativeId: 1, idempotency_key: 1 },
      {
        unique: true,
        name: 'cooperativeId_1_idempotency_key_1',
        partialFilterExpression: { idempotency_key: { $type: 'string', $gt: '' } },
      }
    );
  }

  // ── Devices: lifecycle status + heartbeat metadata ──
  const devices = db.collection('devices');
  log(`${APPLY ? 'Backfilling' : 'Would backfill'} device lifecycle fields`);
  if (APPLY) {
    await devices.updateMany(
      { status: { $exists: false }, approved: true, revoked: { $ne: true } },
      { $set: { status: 'approved', last_heartbeat_at: null, last_sync_at: null } }
    );
    await devices.updateMany(
      {
        status: { $exists: false },
        $or: [{ approved: { $ne: true } }, { approved: { $exists: false } }],
        revoked: { $ne: true },
      },
      { $set: { status: 'pending_approval', last_heartbeat_at: null, last_sync_at: null } }
    );
    await devices.updateMany(
      { revoked: true },
      { $set: { status: 'revoked' } }
    );
  }

  await createIfMissing(
    devices,
    { cooperativeId: 1, status: 1 },
    { name: 'cooperativeId_1_status_1' }
  );
  await createIfMissing(
    devices,
    { cooperativeId: 1, last_seen: -1 },
    { name: 'cooperativeId_1_last_seen_-1' }
  );

  log('Done');
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error('[batch3-migration] failed:', error.message);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});
