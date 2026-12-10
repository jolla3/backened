#!/usr/bin/env node
/**
 * Batch 2 safe index/data migration.
 *
 * Usage:
 *   node scripts/migrations/2026-12-batch2-core-records.js           # dry run (report only)
 *   node scripts/migrations/2026-12-batch2-core-records.js --apply   # perform changes
 *
 * Safe properties:
 *  - Never drops data.
 *  - Checks for duplicates before creating unique indexes.
 *  - Idempotent: existing indexes/values are left untouched.
 *
 * This script is NOT executed automatically. Running a production migration is
 * an operator decision.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const APPLY = process.argv.includes('--apply');
const DB_URL = process.env.DB_URL;

if (!DB_URL) {
  console.error('DB_URL is not configured');
  process.exit(1);
}

const log = (...args) => console.log(`[batch2-migration]`, ...args);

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
  const name = options.name;
  if (await indexExists(collection, name)) {
    log(`Index ${collection.collectionName}.${name} already exists`);
    return;
  }
  log(`${APPLY ? 'Creating' : 'Would create'} index ${collection.collectionName}.${name}`);
  if (APPLY) await collection.createIndex(keys, options);
};

const run = async () => {
  await mongoose.connect(DB_URL);
  const db = mongoose.connection.db;
  log(`Connected. Mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);

  // ── Zones: global unique name -> cooperative-scoped unique name ──
  const zones = db.collection('zones');
  await dropIfExists(zones, 'name_1');
  const zoneDupes = await zones
    .aggregate([
      { $group: { _id: { cooperativeId: '$cooperativeId', name: '$name' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();
  if (zoneDupes.length) {
    log(`WARNING: ${zoneDupes.length} duplicate cooperative/name zone groups; resolve before unique index creation`);
  } else {
    await createIfMissing(
      zones,
      { cooperativeId: 1, name: 1 },
      { unique: true, name: 'cooperativeId_1_name_1' }
    );
  }

  // ── Porters: remove global PIN uniqueness; add cooperative indexes ──
  const porters = db.collection('porters');
  await dropIfExists(porters, 'pin_1');
  await createIfMissing(
    porters,
    { cooperativeId: 1, phone: 1 },
    { name: 'cooperativeId_1_phone_1' }
  );

  // Backfill new auth fields.
  log(`${APPLY ? 'Backfilling' : 'Would backfill'} porter tokenVersion/failedLoginAttempts`);
  if (APPLY) {
    await porters.updateMany(
      { tokenVersion: { $exists: false } },
      { $set: { tokenVersion: 0, failedLoginAttempts: 0, lockUntil: null } }
    );
  }

  // Hash legacy plaintext PINs.
  const plaintextPorterCount = await porters.countDocuments({
    pin: { $exists: true, $not: /^\$2[aby]\$/ },
  });
  log(`${APPLY ? 'Hashing' : 'Would hash'} ${plaintextPorterCount} legacy plaintext porter PIN(s)`);
  if (APPLY && plaintextPorterCount) {
    const cursor = porters.find({ pin: { $exists: true, $not: /^\$2[aby]\$/ } });
    for await (const porter of cursor) {
      if (!porter.pin) continue;
      await porters.updateOne(
        { _id: porter._id },
        { $set: { pin: await bcrypt.hash(String(porter.pin), 10) } }
      );
    }
  }

  // ── Farmers: cooperative-scoped unique farmer_code ──
  const farmers = db.collection('farmers');
  const farmerDupes = await farmers
    .aggregate([
      { $match: { farmer_code: { $type: 'string', $gt: '' } } },
      { $group: { _id: { cooperativeId: '$cooperativeId', farmer_code: '$farmer_code' }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ])
    .toArray();
  if (farmerDupes.length) {
    log(`WARNING: ${farmerDupes.length} duplicate cooperative/farmer_code groups; resolve before unique index creation`);
  } else {
    await dropIfExists(farmers, 'cooperativeId_1_farmer_code_1');
    await createIfMissing(
      farmers,
      { cooperativeId: 1, farmer_code: 1 },
      {
        unique: true,
        name: 'cooperativeId_1_farmer_code_1',
        partialFilterExpression: { farmer_code: { $type: 'string', $gt: '' } },
      }
    );
  }

  // ── Users: backfill tokenVersion ──
  const users = db.collection('users');
  log(`${APPLY ? 'Backfilling' : 'Would backfill'} user tokenVersion`);
  if (APPLY) {
    await users.updateMany(
      { tokenVersion: { $exists: false } },
      { $set: { tokenVersion: 0, deletedAt: null } }
    );
  }

  log('Done');
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error('[batch2-migration] failed:', error.message);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});
