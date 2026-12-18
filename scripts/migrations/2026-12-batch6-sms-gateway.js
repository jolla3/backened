#!/usr/bin/env node
/**
 * Batch 6 safe schema/data migration (SMS and gateway).
 *
 * Usage:
 *   node scripts/migrations/2026-12-batch6-sms-gateway.js           # dry run
 *   node scripts/migrations/2026-12-batch6-sms-gateway.js --apply
 *
 * Safe properties:
 *  - Never deletes business records.
 *  - Backfills legacy cooperative SMS flags. Current deployments also run
 *    an idempotent startup migration that enables SMS by default for all
 *    existing cooperatives; new cooperatives default to enabled.
 *  - Removes only the retired plaintext gateway secret fields (the hashes stay).
 *  - Creates the shared SMS rate-window TTL index if missing.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const DB_URL = process.env.DB_URL;

if (!DB_URL) {
  console.error('DB_URL is not configured');
  process.exit(1);
}

const log = (...args) => console.log('[batch6-migration]', ...args);

const indexExists = async (collection, name) => {
  const indexes = await collection.indexes();
  return indexes.some((idx) => idx.name === name);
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

  // ── Cooperatives: preserve SMS delivery for existing tenants ──
  const cooperatives = db.collection('cooperatives');
  const missingFlag = await cooperatives.countDocuments({ smsEnabled: { $exists: false } });
  log(`${APPLY ? 'Enabling' : 'Would enable'} SMS for ${missingFlag} cooperative(s)`);
  if (APPLY && missingFlag) {
    await cooperatives.updateMany(
      { smsEnabled: { $exists: false } },
      { $set: { smsEnabled: true, updatedAt: new Date() } }
    );
  }

  // ── Gateways: drop retired plaintext secrets ──
  const gateways = db.collection('smsgateways');
  const withPlaintext = await gateways.countDocuments({
    $or: [{ plainSecret: { $exists: true } }, { stagedPlainSecret: { $exists: true } }],
  });
  log(`${APPLY ? 'Removing' : 'Would remove'} plaintext secrets from ${withPlaintext} gateway(s)`);
  if (APPLY && withPlaintext) {
    await gateways.updateMany(
      {
        $or: [{ plainSecret: { $exists: true } }, { stagedPlainSecret: { $exists: true } }],
      },
      { $unset: { plainSecret: '', stagedPlainSecret: '' } }
    );
  }

  // ── Shared rate-window counters (TTL cleanup) ──
  const counters = db.collection('counters');
  await createIfMissing(counters, { expiresAt: 1 }, {
    name: 'expiresAt_1',
    expireAfterSeconds: 0,
  });

  // ── Outbound SMS cooperative/idempotency uniqueness ──
  const outbound = db.collection('outboundsms');
  await createIfMissing(
    outbound,
    { cooperativeId: 1, idempotencyKey: 1 },
    {
      name: 'cooperativeId_1_idempotencyKey_1',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $exists: true, $ne: null } },
    }
  );

  // ── Jobs stuck mid-send: reconcile, never auto-replay ──
  const staleCutoff = new Date(Date.now() - 5 * 60 * 1000);
  const stale = await outbound.countDocuments({
    status: 'processing',
    processingStartedAt: { $lte: staleCutoff },
  });
  log(`${APPLY ? 'Marking' : 'Would mark'} ${stale} stale in-flight job(s) as unknown`);
  if (APPLY && stale) {
    await outbound.updateMany(
      { status: 'processing', processingStartedAt: { $lte: staleCutoff } },
      {
        $set: {
          status: 'unknown',
          error: 'Stale processing job during batch 6 migration – reconcile with provider',
          updatedAt: new Date(),
        },
      }
    );
  }

  log('Done');
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error('[batch6-migration] failed:', error.message);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});
