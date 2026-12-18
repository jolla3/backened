jest.mock('mongoose', () => ({
  connection: { db: null },
}));

const mongoose = require('mongoose');
const {
  MIGRATION_ID,
  runCooperativeSmsDefaultsMigration,
} = require('../services/cooperativeSmsMigration');

describe('cooperative SMS defaults migration', () => {
  it('enables all existing cooperatives once and records an idempotency marker', async () => {
    const migrationCollection = {
      findOne: jest.fn().mockResolvedValue(null),
      updateOne: jest.fn().mockResolvedValue({ acknowledged: true, upsertedCount: 1 }),
    };
    const cooperativeCollection = {
      updateMany: jest.fn().mockResolvedValue({ matchedCount: 4, modifiedCount: 4 }),
    };
    const db = {
      collection: jest.fn((name) => (
        name === 'systemmigrations' ? migrationCollection : cooperativeCollection
      )),
    };
    mongoose.connection.db = db;

    const result = await runCooperativeSmsDefaultsMigration();

    expect(migrationCollection.findOne).toHaveBeenCalledWith({ _id: MIGRATION_ID });
    expect(cooperativeCollection.updateMany).toHaveBeenCalledWith(
      { smsEnabled: { $ne: true } },
      { $set: { smsEnabled: true, updatedAt: expect.any(Date) } }
    );
    expect(migrationCollection.updateOne).toHaveBeenCalledWith(
      { _id: MIGRATION_ID },
      {
        $setOnInsert: {
          migration: MIGRATION_ID,
          appliedAt: expect.any(Date),
          matchedCount: 4,
          modifiedCount: 4,
        },
      },
      { upsert: true }
    );
    expect(result).toEqual({ alreadyApplied: false, matchedCount: 4, modifiedCount: 4 });
  });

  it('does not overwrite cooperative choices after the migration marker exists', async () => {
    const migrationCollection = {
      findOne: jest.fn().mockResolvedValue({ _id: MIGRATION_ID }),
      updateOne: jest.fn(),
    };
    const cooperativeCollection = { updateMany: jest.fn() };
    mongoose.connection.db = {
      collection: jest.fn((name) => (
        name === 'systemmigrations' ? migrationCollection : cooperativeCollection
      )),
    };

    const result = await runCooperativeSmsDefaultsMigration();

    expect(result).toEqual({ alreadyApplied: true, matchedCount: 0, modifiedCount: 0 });
    expect(cooperativeCollection.updateMany).not.toHaveBeenCalled();
    expect(migrationCollection.updateOne).not.toHaveBeenCalled();
  });
});
