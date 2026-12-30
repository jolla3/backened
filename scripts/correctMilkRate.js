const mongoose = require('mongoose');

const Transaction = require('../models/transaction');
const Ledger = require('../models/ledger');
const Farmer = require('../models/farmer');
const RateVersion = require('../models/rateVersion');
const { postWalletMovements, runWalletTransaction } = require('../utils/walletLedger');

const DB_URL = process.env.DB_URL || process.env.MONGO_URI;

// ============================================================
// DATABASE
// ============================================================


// ============================================================
// CONFIGURATION
// ============================================================

const COOP_ID = new mongoose.Types.ObjectId(
  '6a6dad832531603e65d5394f'
);

const OLD_RATE = 50;
const NEW_RATE = 52;

const DATE_START = '2026-08-01';
const DATE_END   = '2026-08-31';

const NEW_RATE_VERSION_ID = new mongoose.Types.ObjectId(
  '6a7b5856306fec8a5794e18b'
);

// ============================================================
// SAFETY
// ============================================================

const APPLY = process.env.APPLY === 'true';

// ============================================================
// GET OLD RATE VERSIONS
// ============================================================

async function getOldRateVersions() {
  return RateVersion.find({
    cooperativeId: COOP_ID,
    rate: OLD_RATE
  }).select('_id');
}

// ============================================================
// FIND AFFECTED TRANSACTIONS
// ============================================================

async function getAffectedTransactions() {

  const oldVersions = await getOldRateVersions();

  const oldRateIds = oldVersions.map(v => v._id);

  if (oldRateIds.length === 0) {
    return [];
  }

  return Transaction.find({
    cooperativeId: COOP_ID,

    type: 'milk',

    status: 'completed',

    collectionDate: {
      $gte: DATE_START,
      $lte: DATE_END
    },

    rate_version_id: {
      $in: oldRateIds
    }
  }).lean();
}

// ============================================================
// MAIN
// ============================================================

async function correctMilkAmounts() {

  console.log('🔍 Searching for affected milk transactions...');

  const transactions = await getAffectedTransactions();

  console.log(`Found ${transactions.length} transactions.`);

  if (transactions.length === 0) {
    console.log('Nothing to update.');
    return;
  }

  // ----------------------------------------------------------
  // Verify new rate version
  // ----------------------------------------------------------

  const newRateVersion = await RateVersion.findOne({
    _id: NEW_RATE_VERSION_ID,
    cooperativeId: COOP_ID,
    rate: NEW_RATE
  });

  if (!newRateVersion) {
    throw new Error(
      `KES ${NEW_RATE} RateVersion ${NEW_RATE_VERSION_ID} does not exist for this cooperative.`
    );
  }

  // ----------------------------------------------------------
  // Calculate totals
  // ----------------------------------------------------------

  let totalLitres = 0;
  let oldTotal = 0;
  let newTotal = 0;

  for (const tx of transactions) {

    const newPayout = Number(tx.litres) * NEW_RATE;

    totalLitres += Number(tx.litres);
    oldTotal += Number(tx.payout);
    newTotal += newPayout;
  }

  const difference = newTotal - oldTotal;

  console.log('\n==========================================');
  console.log('CORRECTION SUMMARY');
  console.log('==========================================');

  console.log(`Transactions : ${transactions.length}`);
  console.log(`Litres       : ${totalLitres}`);
  console.log(`Old payout   : KES ${oldTotal}`);
  console.log(`New payout   : KES ${newTotal}`);
  console.log(`Difference   : KES ${difference}`);

  console.log('==========================================\n');

  // ----------------------------------------------------------
  // DRY RUN
  // ----------------------------------------------------------

  if (!APPLY) {

    console.log(
      'DRY RUN ONLY. Nothing has been changed.'
    );

    console.log(
      'Run with APPLY=true to actually update the database.'
    );

    return;
  }

  // ==========================================================
  // APPLY
  // ==========================================================

  console.log('🚀 APPLY=true');
  console.log('Appending guarded rate-correction movements...\n');

  let transactionUpdated = 0;
  let ledgerUpdated = 0;
  let skipped = 0;

  // Each transaction is corrected atomically: the historical Transaction is
  // updated and an append-only REVERSAL captures the payout delta. Existing
  // Ledger amounts/running balances are treated as immutable history.
  for (const listedTx of transactions) {
    const oldPayout = Math.round((Number(listedTx.payout) + Number.EPSILON) * 100) / 100;
    const newPayout = Math.round((Number(listedTx.litres) * NEW_RATE + Number.EPSILON) * 100) / 100;
    const diff = Math.round((newPayout - oldPayout + Number.EPSILON) * 100) / 100;

    const outcome = await runWalletTransaction(async (session) => {
      const tx = await Transaction.findOne({
        _id: listedTx._id,
        cooperativeId: COOP_ID,
        type: 'milk',
        status: 'completed',
      }).session(session).lean();

      if (!tx) return { skipped: true };
      const currentPayout = Math.round((Number(tx.payout) + Number.EPSILON) * 100) / 100;
      const targetVersion = String(NEW_RATE_VERSION_ID);
      if (
        currentPayout === newPayout &&
        String(tx.rate_version_id || '') === targetVersion
      ) {
        return { skipped: true, alreadyCorrected: true };
      }
      if (currentPayout !== oldPayout) {
        return { skipped: true, changedPayout: true };
      }

      let ledgerRow = null;
      let ledgerReplayed = false;
      if (Math.abs(diff) >= 0.01) {
        const posted = await postWalletMovements({
          cooperativeId: COOP_ID,
          farmerId: tx.farmer_id,
          session,
          movements: [{
            transactionId: tx._id,
            type: 'REVERSAL',
            amount: diff,
            description: `Milk rate correction ${tx.receipt_num || tx._id} (KES ${OLD_RATE} -> KES ${NEW_RATE})`,
            reference: `RATE-CORRECTION-${tx._id}`,
            createdBySource: 'DEVELOPER',
            createdByDeveloperId: String(process.env.RATE_CORRECTION_DEVELOPER_ID || 'script'),
            idempotencyKey: `milk-rate-correction:${COOP_ID}:${tx._id}`,
            metadata: {
              source: 'MILK_RATE_CORRECTION_SCRIPT',
              originalTransactionId: String(tx._id),
              previousPayout: oldPayout,
              newPayout,
              deltaPayout: diff,
              oldRate: OLD_RATE,
              newRate: NEW_RATE,
              newRateVersionId: String(NEW_RATE_VERSION_ID),
            },
            timestamp: new Date(),
          }],
        });
        ledgerRow = posted.entry;
        ledgerReplayed = posted.wasAlreadyDone;
      }

      const txResult = await Transaction.updateOne(
        {
          _id: tx._id,
          cooperativeId: COOP_ID,
          payout: oldPayout,
        },
        {
          $set: {
            payout: newPayout,
            rate_version_id: NEW_RATE_VERSION_ID,
            'metadata.milkRateCorrection': {
              previousPayout: oldPayout,
              newPayout,
              deltaPayout: diff,
              oldRate: OLD_RATE,
              newRate: NEW_RATE,
              newRateVersionId: String(NEW_RATE_VERSION_ID),
              correctedAt: new Date().toISOString(),
              ledgerId: ledgerRow ? String(ledgerRow._id) : null,
            },
          },
        },
        { session }
      );
      if (txResult.matchedCount !== 1) {
        const conflict = new Error(`Transaction ${tx._id} changed concurrently during correction`);
        conflict.code = 'WALLET_CONCURRENCY_CONFLICT';
        conflict.statusCode = 409;
        throw conflict;
      }

      return { skipped: false, ledgerReplayed, diff };
    }, { maxAttempts: 3 });

    if (outcome.skipped) {
      skipped += 1;
      console.log(`⚠️ Transaction ${listedTx._id} skipped.`);
      continue;
    }

    transactionUpdated += 1;
    if (Math.abs(outcome.diff) >= 0.01 && !outcome.ledgerReplayed) {
      ledgerUpdated += 1;
    }
    console.log(
      `✅ ${listedTx._id} | ${listedTx.litres}L | ` +
      `KES ${oldPayout} → KES ${newPayout}`
    );
  }

  // ==========================================================
  // FINAL
  // ==========================================================

  console.log('\n==========================================');
  console.log('✅ CORRECTION COMPLETE');
  console.log('==========================================');

  console.log(
    `Transactions updated : ${transactionUpdated}`
  );

  console.log(
    `Historical rows left immutable; correction Ledger rows appended: ${ledgerUpdated}`
  );

  console.log(
    `Skipped transactions : ${skipped}`
  );

  console.log(
    `Total correction: KES ${difference}`
  );

  console.log('==========================================');
}

// ============================================================
// CONNECT
// ============================================================

if (!DB_URL) {
  console.error(
    '❌ MONGODB_URI is not set.'
  );

  process.exit(1);
}

mongoose
  .connect(DB_URL)
  .then(async () => {

    console.log('✅ MongoDB connected');

    try {

      await correctMilkAmounts();

      await mongoose.disconnect();

      process.exit(0);

    } catch (error) {

      console.error(
        '\n❌ CORRECTION FAILED'
      );

      console.error(error);

      await mongoose.disconnect();

      process.exit(1);
    }
  })
  .catch(error => {

    console.error(
      '❌ MongoDB connection failed:',
      error
    );

    process.exit(1);
  });