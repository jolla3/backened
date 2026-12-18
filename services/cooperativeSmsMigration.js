const mongoose = require('mongoose');
const logger = require('../utils/logger');

const MIGRATION_ID = 'cooperative-sms-enabled-by-default-v1';

let inFlightMigration = null;

const runCooperativeSmsDefaultsMigration = async ({ db = mongoose.connection.db } = {}) => {
  if (!db) {
    throw new Error('MongoDB connection is not ready for cooperative SMS migration');
  }

  const migrationCollection = db.collection('systemmigrations');
  const existingMigration = await migrationCollection.findOne({ _id: MIGRATION_ID });
  if (existingMigration) {
    return { alreadyApplied: true, matchedCount: 0, modifiedCount: 0 };
  }

  // Existing records may contain false from the old schema default, not an
  // intentional opt-out. This one-time migration enables SMS for every
  // cooperative that is not already enabled. The migration marker prevents
  // later restarts from overriding a deliberate future opt-out.
  const result = await db.collection('cooperatives').updateMany(
    { smsEnabled: { $ne: true } },
    { $set: { smsEnabled: true, updatedAt: new Date() } }
  );

  await migrationCollection.updateOne(
    { _id: MIGRATION_ID },
    {
      $setOnInsert: {
        migration: MIGRATION_ID,
        appliedAt: new Date(),
        matchedCount: result.matchedCount,
        modifiedCount: result.modifiedCount,
      },
    },
    { upsert: true }
  );

  const summary = {
    alreadyApplied: false,
    matchedCount: result.matchedCount,
    modifiedCount: result.modifiedCount,
  };
  logger.info('Cooperative SMS defaults migration completed', summary);
  return summary;
};

const ensureCooperativeSmsDefaults = () => {
  if (!inFlightMigration) {
    inFlightMigration = runCooperativeSmsDefaultsMigration().catch((error) => {
      // Permit the next SMS request or startup to retry after a transient DB error.
      inFlightMigration = null;
      throw error;
    });
  }
  return inFlightMigration;
};

module.exports = {
  MIGRATION_ID,
  runCooperativeSmsDefaultsMigration,
  ensureCooperativeSmsDefaults,
};
