#!/usr/bin/env node
/**
 * Batch 5 safe schema/data migration (settlements and payments).
 *
 * Usage:
 *   node scripts/migrations/2026-12-batch5-settlements-payments.js           # dry run
 *   node scripts/migrations/2026-12-batch5-settlements-payments.js --apply
 *
 * Safe properties:
 *  - Never drops data; only backfills missing fields and index definitions.
 *  - Idempotent: existing values are preserved.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const DB_URL = process.env.DB_URL;

if (!DB_URL) {
  console.error('DB_URL is not configured');
  process.exit(1);
}

const log = (...args) => console.log('[batch5-migration]', ...args);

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

const backfill = async (collection, filter, update, label) => {
  const count = await collection.countDocuments(filter);
  log(`${APPLY ? 'Backfilling' : 'Would backfill'} ${count} ${label}`);
  if (APPLY && count) await collection.updateMany(filter, update);
};

const run = async () => {
  await mongoose.connect(DB_URL);
  const db = mongoose.connection.db;
  log(`Connected. Mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);

  // ── Settlements: persist canonical position aliases ──
  const settlements = db.collection('settlements');
  await backfill(
    settlements,
    { periodNet: { $exists: false } },
    { $set: { periodNet: '$netPayable' } },
    'settlement periodNet'
  );
  await backfill(
    settlements,
    { amountPayable: { $exists: false } },
    { $set: { amountPayable: '$totalPayable' } },
    'settlement amountPayable'
  );
  await backfill(
    settlements,
    { amountOwedToCoop: { $exists: false } },
    { $set: { amountOwedToCoop: '$closingOutstandingBalance' } },
    'settlement amountOwedToCoop'
  );
  await backfill(
    settlements,
    { payableToFarmer: { $exists: false } },
    { $set: { payableToFarmer: '$amountPayable', amountOwedByFarmer: '$amountOwedToCoop' } },
    'settlement payable aliases'
  );
  if (APPLY) {
    const cursor = settlements.find({
      $or: [
        { closingBalance: { $exists: false } },
        { netPosition: { $exists: false } },
      ],
    });
    for await (const doc of cursor) {
      const closing = Number(doc.openingBalance || 0) + Number(doc.netPayable || 0);
      await settlements.updateOne(
        { _id: doc._id },
        {
          $set: {
            closingBalance: doc.closingBalance != null ? doc.closingBalance : closing,
            netPosition: doc.netPosition != null ? doc.netPosition : closing,
          },
        }
      );
    }
    log('Backfilled settlement closing balances');
  } else {
    const count = await settlements.countDocuments({
      $or: [{ closingBalance: { $exists: false } }, { netPosition: { $exists: false } }],
    });
    log(`Would backfill ${count} settlement closing balances`);
  }

  // ── Batches: persist report aliases ──
  const batches = db.collection('settlementbatches');
  await backfill(
    batches,
    { totalPayableToFarmers: { $exists: false }, totalPayable: { $exists: true } },
    [{ $set: { totalPayableToFarmers: '$totalPayable' } }],
    'settlement batch payable aliases'
  );

  // ── Ledger: idempotency key used by settlement generation ──
  const ledgers = db.collection('ledgers');
  await dropIfExists(ledgers, 'idempotencyKey_1');
  const duplicateLedgerKeys = await ledgers
    .aggregate([
      { $match: { idempotencyKey: { $type: 'string', $gt: '' } } },
      {
        $group: {
          _id: { cooperativeId: '$cooperativeId', idempotencyKey: '$idempotencyKey' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 20 },
    ])
    .toArray();
  if (duplicateLedgerKeys.length) {
    log(
      `WARNING: ${duplicateLedgerKeys.length} duplicate cooperative/idempotencyKey ledger groups found. ` +
        'Resolve them before creating the unique index.'
    );
  } else {
    await createIfMissing(
      ledgers,
      { cooperativeId: 1, idempotencyKey: 1 },
      {
        unique: true,
        name: 'cooperativeId_1_idempotencyKey_1',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      }
    );
  }

  // ── Payments: global idempotency key -> cooperative-scoped ──
  const payments = db.collection('payments');
  await dropIfExists(payments, 'idempotencyKey_1');

  const duplicateKeys = await payments
    .aggregate([
      { $match: { idempotencyKey: { $type: 'string', $gt: '' } } },
      {
        $group: {
          _id: { cooperativeId: '$cooperativeId', idempotencyKey: '$idempotencyKey' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 20 },
    ])
    .toArray();

  if (duplicateKeys.length) {
    log(
      `WARNING: ${duplicateKeys.length} duplicate cooperative/idempotencyKey payment groups found. ` +
        'Resolve them before creating the unique index.'
    );
  } else {
    await createIfMissing(
      payments,
      { cooperativeId: 1, idempotencyKey: 1 },
      {
        unique: true,
        name: 'cooperativeId_1_idempotencyKey_1',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      }
    );
  }

  log('Done');
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error('[batch5-migration] failed:', error.message);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});
