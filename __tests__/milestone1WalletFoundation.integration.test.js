const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const SettlementBatch = require('../models/SettlementBatch');
const {
  postWalletMovements,
  runWalletTransaction,
  getWalletBalance,
  getLatestWalletRow,
  getMaxPostingSeq,
} = require('../utils/walletLedger');
const {
  ensurePeriodGuard,
  incrementAllocationRevision,
  lockOpenPeriodGuard,
  PeriodLockedError,
} = require('../utils/settlementPeriodGuard');

jest.setTimeout(60000);

let replSet;

const makeActor = () => new mongoose.Types.ObjectId();

const createFarmer = async (overrides = {}) => {
  const cooperativeId = overrides.cooperativeId || new mongoose.Types.ObjectId();
  return Farmer.create({
    name: 'Milestone Farmer',
    cooperativeId,
    currentBalance: 0,
    ...overrides,
  });
};

const postSingle = ({
  cooperativeId,
  farmerId,
  session,
  type = 'MILK_CREDIT',
  amount,
  idempotencyKey,
  createdBy,
  description = 'milestone movement',
  reference = 'MILESTONE-REF',
  timestamp,
  conflictCode,
}) => postWalletMovements({
  cooperativeId,
  farmerId,
  session,
  ...(conflictCode ? { conflictCode } : {}),
  movements: [{
    type,
    amount,
    description,
    reference,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(timestamp ? { timestamp } : {}),
  }],
});

const runPost = (options, txOptions = { maxAttempts: 5 }) => (
  runWalletTransaction(async (session) => postSingle({ ...options, session }), txOptions)
);

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replSet.getUri('milestone1_wallet_foundation_test'));
  await Promise.all([Farmer.init(), Ledger.init(), SettlementBatch.init()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    Farmer.deleteMany({}),
    Ledger.deleteMany({}),
    SettlementBatch.deleteMany({}),
  ]);
});

describe('Milestone 1 guarded wallet transactions', () => {
  it('atomically appends multi-row movements and initializes postingSeq after legacy rows', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 80 });
    const cooperativeId = farmer.cooperativeId;
    const legacy = await Ledger.create({
      cooperativeId,
      farmerId: farmer._id,
      type: 'FEED_DEBIT',
      amount: -20,
      runningBalance: 80,
      description: 'legacy row',
      createdBy: actor,
      timestamp: new Date('2025-01-01T00:00:00.000Z'),
    });
    await Farmer.updateOne(
      { _id: farmer._id },
      { $set: { lastLedgerId: legacy._id, lastPostingSeq: 0 } }
    );

    const result = await runWalletTransaction(async (session) => postWalletMovements({
      cooperativeId,
      farmerId: farmer._id,
      session,
      movements: [
        {
          type: 'MILK_CREDIT',
          amount: 50,
          description: 'milk credit',
          reference: 'M-1',
          createdBy: actor,
        },
        {
          type: 'FEED_DEBIT',
          amount: -15,
          description: 'feed debit',
          reference: 'F-1',
          createdBy: actor,
        },
      ],
    }));

    expect(result.wasAlreadyDone).toBe(false);
    expect(result.previousBalance).toBe(80);
    expect(result.newBalance).toBe(115);
    expect(result.lastPostingSeq).toBe(2);
    expect(result.entries.map((entry) => entry.postingSeq)).toEqual([1, 2]);
    expect(result.entries.map((entry) => entry.runningBalance)).toEqual([130, 115]);

    const legacyAfter = await Ledger.findById(legacy._id).lean();
    expect(legacyAfter.postingSeq).toBeUndefined();
    expect(legacyAfter.runningBalance).toBe(80);
    expect(legacyAfter.amount).toBe(-20);

    const updatedFarmer = await Farmer.findById(farmer._id).lean();
    expect(updatedFarmer.currentBalance).toBe(115);
    expect(updatedFarmer.lastLedgerId.toString()).toBe(result.entries[1]._id.toString());
    expect(updatedFarmer.lastPostingSeq).toBe(2);

    const latest = await getLatestWalletRow({ cooperativeId, farmerId: farmer._id });
    expect(latest._id.toString()).toBe(result.entries[1]._id.toString());
    const wallet = await getWalletBalance({ cooperativeId, farmerId: farmer._id });
    expect(wallet.balance).toBe(115);
  });

  it('continues from the highest existing numeric postingSeq when the Farmer projection is stale/missing', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 50 });
    const existing = await Ledger.create({
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
      type: 'MILK_CREDIT',
      amount: 50,
      runningBalance: 50,
      postingSeq: 5,
      createdBy: actor,
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
    });
    await Farmer.collection.updateOne(
      { _id: farmer._id },
      { $set: { lastLedgerId: existing._id }, $unset: { lastPostingSeq: '' } }
    );

    const result = await runPost({
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
      amount: 10,
      createdBy: actor,
    });

    expect(result.entry.postingSeq).toBe(6);
    expect(result.lastPostingSeq).toBe(6);
    expect(await getMaxPostingSeq({
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
    })).toBe(6);
    const updatedFarmer = await Farmer.findById(farmer._id).lean();
    expect(updatedFarmer.lastPostingSeq).toBe(6);
    expect(updatedFarmer.currentBalance).toBe(60);
  });

  it('replays matching idempotency keys and rejects a reused key with a conflicting payload', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });
    const base = {
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
      amount: 25,
      idempotencyKey: 'idem-key-1',
      createdBy: actor,
      description: 'idempotent credit',
      reference: 'IDEM-1',
    };

    const first = await runPost(base);
    const replay = await runPost(base);

    expect(first.wasAlreadyDone).toBe(false);
    expect(replay.wasAlreadyDone).toBe(true);
    expect(first.newBalance).toBe(125);
    expect(replay.previousBalance).toBe(100);
    expect(replay.newBalance).toBe(125);
    expect(replay.lastPostingSeq).toBe(1);
    expect(replay.entry._id.toString()).toBe(first.entry._id.toString());
    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(1);

    await expect(runPost({ ...base, amount: 30 }))
      .rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    await expect(runPost({ ...base, type: 'BONUS' }))
      .rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });

    const unchanged = await Farmer.findById(farmer._id).lean();
    expect(unchanged.currentBalance).toBe(125);
    expect(unchanged.lastPostingSeq).toBe(1);
    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(1);
  });

  it('rejects a partially conflicting multi-row idempotency request without writing any row', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });
    const cooperativeId = farmer.cooperativeId;

    const first = await runWalletTransaction(async (session) => postWalletMovements({
      cooperativeId,
      farmerId: farmer._id,
      session,
      movements: [{
        type: 'MILK_CREDIT',
        amount: 10,
        description: 'first row',
        reference: 'R-1',
        createdBy: actor,
        idempotencyKey: 'multi-key-1',
      }],
    }));

    await expect(runWalletTransaction(async (session) => postWalletMovements({
      cooperativeId,
      farmerId: farmer._id,
      session,
      movements: [
        {
          type: 'MILK_CREDIT',
          amount: 10,
          description: 'first row',
          reference: 'R-1',
          createdBy: actor,
          idempotencyKey: 'multi-key-1',
        },
        {
          type: 'MILK_CREDIT',
          amount: 20,
          description: 'new row',
          reference: 'R-2',
          createdBy: actor,
          idempotencyKey: 'multi-key-2',
        },
      ],
    }))).rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });

    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(1);
    expect(first.entry.postingSeq).toBe(1);
    const unchanged = await Farmer.findById(farmer._id).lean();
    expect(unchanged.currentBalance).toBe(110);
    expect(unchanged.lastPostingSeq).toBe(1);
  });

  it('serializes concurrent same-key requests to one journal row and replays the waiter', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });
    const options = {
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
      amount: 10,
      idempotencyKey: 'race-same-key',
      createdBy: actor,
      description: 'race replay',
      reference: 'RACE-1',
    };

    const results = await Promise.all([
      runPost(options, { maxAttempts: 6 }),
      runPost(options, { maxAttempts: 6 }),
    ]);

    expect(results).toHaveLength(2);
    expect(results.map((item) => item.wasAlreadyDone).sort()).toEqual([false, true]);
    expect(results.every((item) => item.newBalance === 110)).toBe(true);
    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(1);
    const rows = await Ledger.find({ farmerId: farmer._id }).lean();
    expect(rows[0].postingSeq).toBe(1);
    const updatedFarmer = await Farmer.findById(farmer._id).lean();
    expect(updatedFarmer.currentBalance).toBe(110);
    expect(updatedFarmer.lastPostingSeq).toBe(1);
  });

  it('retries concurrent writers with fresh reads and produces a single ordered postingSeq chain', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });

    const results = await Promise.all([10, 20, 30].map((amount, index) => runPost({
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
      amount,
      idempotencyKey: `concurrent-${index + 1}`,
      createdBy: actor,
      description: `concurrent ${amount}`,
      reference: `C-${index + 1}`,
    }, { maxAttempts: 8 })));

    expect(results).toHaveLength(3);
    expect(results.every((item) => item.wasAlreadyDone === false)).toBe(true);
    const rows = await Ledger.find({ farmerId: farmer._id }).sort({ postingSeq: 1 }).lean();
    expect(rows.map((row) => row.postingSeq)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.amount).reduce((sum, amount) => sum + amount, 0)).toBe(60);
    let expectedBalance = 100;
    for (const row of rows) {
      expectedBalance += row.amount;
      expect(row.runningBalance).toBe(expectedBalance);
    }
    expect(expectedBalance).toBe(160);
    const updatedFarmer = await Farmer.findById(farmer._id).lean();
    expect(updatedFarmer.currentBalance).toBe(160);
    expect(updatedFarmer.lastPostingSeq).toBe(3);
    expect(updatedFarmer.lastLedgerId.toString()).toBe(rows[2]._id.toString());
  });

  it('rolls back both the inserted Ledger row and Farmer projection when the guard returns null', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });
    const updateSpy = jest.spyOn(Farmer, 'findOneAndUpdate').mockResolvedValue(null);

    try {
      await expect(runPost({
        cooperativeId: farmer.cooperativeId,
        farmerId: farmer._id,
        amount: 50,
        createdBy: actor,
      }, { maxAttempts: 1 })).rejects.toMatchObject({
        code: 'WALLET_CONCURRENCY_CONFLICT',
        statusCode: 409,
      });
    } finally {
      updateSpy.mockRestore();
    }

    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(0);
    const unchanged = await Farmer.findById(farmer._id).lean();
    expect(unchanged.currentBalance).toBe(100);
    expect(unchanged.lastLedgerId).toBeUndefined();
    expect(unchanged.lastPostingSeq).toBe(0);
  });

  it('uses postingSeq rather than timestamps for latest/summary reads and ignores non-wallet rows', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });
    const cooperativeId = farmer.cooperativeId;

    const first = await runPost({
      cooperativeId,
      farmerId: farmer._id,
      amount: 10,
      createdBy: actor,
      timestamp: new Date('2030-01-01T00:00:00.000Z'),
      description: 'seq 1 newer timestamp',
    });
    const second = await runPost({
      cooperativeId,
      farmerId: farmer._id,
      amount: -5,
      createdBy: actor,
      timestamp: new Date('2020-01-01T00:00:00.000Z'),
      description: 'seq 2 older timestamp',
    });
    await Ledger.create({
      cooperativeId,
      farmerId: farmer._id,
      type: 'FEED_CASH_SALE',
      amount: -50,
      runningBalance: 55,
      description: 'legacy non-wallet cash sale',
      createdBy: actor,
      timestamp: new Date('2040-01-01T00:00:00.000Z'),
    });

    const latest = await getLatestWalletRow({ cooperativeId, farmerId: farmer._id });
    expect(latest._id.toString()).toBe(second.entry._id.toString());
    expect(first.entry.postingSeq).toBe(1);
    expect(second.entry.postingSeq).toBe(2);
    const wallet = await getWalletBalance({ cooperativeId, farmerId: farmer._id });
    expect(wallet.balance).toBe(105);
  });

  it('rolls back journal and projection when the enclosing transaction aborts after posting', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });

    await expect(runWalletTransaction(async (session) => {
      await postSingle({
        cooperativeId: farmer.cooperativeId,
        farmerId: farmer._id,
        session,
        amount: 25,
        createdBy: actor,
        idempotencyKey: 'rollback-after-post',
      });
      throw new Error('business write failed after wallet posting');
    }, { maxAttempts: 1 })).rejects.toThrow('business write failed after wallet posting');

    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(0);
    const unchanged = await Farmer.findById(farmer._id).lean();
    expect(unchanged.currentBalance).toBe(100);
    expect(unchanged.lastLedgerId).toBeUndefined();
    expect(unchanged.lastPostingSeq).toBe(0);
  });

  it('rejects idempotency replay when descriptive payload fields differ or are newly supplied', async () => {
    const actor = makeActor();
    const farmer = await createFarmer({ currentBalance: 100 });
    const base = {
      cooperativeId: farmer.cooperativeId,
      farmerId: farmer._id,
      amount: 15,
      idempotencyKey: 'idem-descriptive',
      createdBy: actor,
      description: 'original description',
      reference: 'ORIGINAL-REF',
    };

    await runPost(base);

    await expect(runPost({ ...base, description: 'changed description' }))
      .rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    await expect(runPost({ ...base, reference: 'CHANGED-REF' }))
      .rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    const withoutDescription = { ...base };
    delete withoutDescription.description;
    await expect(runPost(withoutDescription))
      .rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });

    expect(await Ledger.countDocuments({ farmerId: farmer._id })).toBe(1);
    const unchanged = await Farmer.findById(farmer._id).lean();
    expect(unchanged.currentBalance).toBe(115);
    expect(unchanged.lastPostingSeq).toBe(1);
  });

  it('enforces partial unique postingSeq/idempotency indexes while allowing legacy missing values', async () => {
    const actor = makeActor();
    const farmerA = await createFarmer();
    const farmerB = await createFarmer({ cooperativeId: farmerA.cooperativeId });
    const base = {
      cooperativeId: farmerA.cooperativeId,
      type: 'MILK_CREDIT',
      runningBalance: 10,
      createdBy: actor,
    };

    await Ledger.create([
      { ...base, farmerId: farmerA._id, amount: 10 },
      { ...base, farmerId: farmerA._id, amount: 10 },
    ]);
    await Ledger.create({ ...base, farmerId: farmerA._id, amount: 10, postingSeq: 1 });
    await expect(
      Ledger.create({ ...base, farmerId: farmerA._id, amount: 10, postingSeq: 1 })
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      Ledger.create({ ...base, farmerId: farmerB._id, amount: 10, postingSeq: 1 })
    ).resolves.toBeTruthy();

    await Ledger.create({
      ...base,
      farmerId: farmerB._id,
      amount: 10,
      idempotencyKey: 'unique-ledger-key',
    });
    await expect(
      Ledger.create({
        ...base,
        farmerId: farmerA._id,
        amount: 10,
        idempotencyKey: 'unique-ledger-key',
      })
    ).rejects.toMatchObject({ code: 11000 });
  });
});

describe('Milestone 1 SettlementBatch period guard', () => {
  const runTx = (work, maxAttempts = 6) => (
    runWalletTransaction(async (session) => work(session), { maxAttempts })
  );

  it('creates one OPEN guard under concurrent creation and preserves it on re-read', async () => {
    const cooperativeId = new mongoose.Types.ObjectId();
    const results = await Promise.all([1, 2, 3].map(() => runTx((session) => (
      ensurePeriodGuard({ cooperativeId, year: 2026, month: 12, session })
    ))));

    expect(results).toHaveLength(3);
    expect(new Set(results.map((doc) => doc._id.toString())).size).toBe(1);
    expect(results[0].status).toBe('OPEN');
    expect(results[0].allocationRevision).toBe(0);
    expect(await SettlementBatch.countDocuments({ cooperativeId, year: 2026, month: 12 })).toBe(1);

    const incremented = await runTx((session) => incrementAllocationRevision({
      cooperativeId,
      year: 2026,
      month: 12,
      session,
    }));
    expect(incremented.allocationRevision).toBe(1);
    const reread = await runTx((session) => ensurePeriodGuard({
      cooperativeId,
      year: 2026,
      month: 12,
      session,
    }));
    expect(reread.status).toBe('OPEN');
    expect(reread.allocationRevision).toBe(1);
  });

  it('atomically increments allocationRevision only while OPEN and supports expectedRevision checks', async () => {
    const cooperativeId = new mongoose.Types.ObjectId();
    const increment = (expectedRevision) => runTx((session) => incrementAllocationRevision({
      cooperativeId,
      year: 2026,
      month: 11,
      session,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    }));

    const first = await increment();
    const second = await increment();
    expect(first.allocationRevision).toBe(1);
    expect(second.allocationRevision).toBe(2);

    const third = await increment(2);
    expect(third.allocationRevision).toBe(3);

    await expect(increment(2)).rejects.toMatchObject({
      code: 'PERIOD_REVISION_CONFLICT',
      statusCode: 409,
    });
    const current = await SettlementBatch.findOne({ cooperativeId, year: 2026, month: 11 }).lean();
    expect(current.allocationRevision).toBe(3);
    expect(current.status).toBe('OPEN');

    await SettlementBatch.updateOne(
      { _id: current._id },
      { $set: { status: 'GENERATED' } }
    );
    await expect(increment()).rejects.toMatchObject({
      code: 'PERIOD_NOT_OPEN',
      statusCode: 409,
    });
    const stillCurrent = await SettlementBatch.findById(current._id).lean();
    expect(stillCurrent.allocationRevision).toBe(3);
  });

  it('serializes concurrent increments and never loses an update', async () => {
    const cooperativeId = new mongoose.Types.ObjectId();
    await runTx((session) => ensurePeriodGuard({
      cooperativeId,
      year: 2026,
      month: 10,
      session,
    }));

    const results = await Promise.all([1, 2, 3, 4].map(() => runTx((session) => (
      incrementAllocationRevision({ cooperativeId, year: 2026, month: 10, session })
    ))));

    expect(results.map((doc) => doc.allocationRevision).sort((a, b) => a - b))
      .toEqual([1, 2, 3, 4]);
    const guard = await SettlementBatch.findOne({ cooperativeId, year: 2026, month: 10 }).lean();
    expect(guard.allocationRevision).toBe(4);
    expect(guard.status).toBe('OPEN');
  });

  it('performs an atomic OPEN->SETTLING transition and rejects later revisions', async () => {
    const cooperativeId = new mongoose.Types.ObjectId();
    await runTx((session) => ensurePeriodGuard({
      cooperativeId,
      year: 2026,
      month: 9,
      session,
    }));
    await runTx((session) => incrementAllocationRevision({
      cooperativeId,
      year: 2026,
      month: 9,
      session,
    }));

    const lockedResults = await Promise.allSettled([
      runTx((session) => lockOpenPeriodGuard({
        cooperativeId,
        year: 2026,
        month: 9,
        session,
      })),
      runTx((session) => lockOpenPeriodGuard({
        cooperativeId,
        year: 2026,
        month: 9,
        session,
      })),
    ]);

    const fulfilled = lockedResults.filter((result) => result.status === 'fulfilled');
    const rejected = lockedResults.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value.status).toBe('SETTLING');
    expect(fulfilled[0].value.allocationRevision).toBe(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(PeriodLockedError);
    expect(rejected[0].reason).toMatchObject({
      code: 'PERIOD_LOCKED',
      statusCode: 409,
      batchStatus: 'SETTLING',
    });

    await expect(runTx((session) => incrementAllocationRevision({
      cooperativeId,
      year: 2026,
      month: 9,
      session,
    }))).rejects.toMatchObject({ code: 'PERIOD_LOCKED', statusCode: 409 });

    const guard = await SettlementBatch.findOne({ cooperativeId, year: 2026, month: 9 }).lean();
    expect(guard.status).toBe('SETTLING');
    expect(guard.allocationRevision).toBe(1);
    const reread = await runTx((session) => ensurePeriodGuard({
      cooperativeId,
      year: 2026,
      month: 9,
      session,
    }));
    expect(reread.status).toBe('SETTLING');
    expect(reread.allocationRevision).toBe(1);
  });

  it('keeps revision increments and OPEN->SETTLING lock mutually serialized', async () => {
    const cooperativeId = new mongoose.Types.ObjectId();
    await runTx((session) => ensurePeriodGuard({
      cooperativeId,
      year: 2026,
      month: 8,
      session,
    }));

    const [incrementResult, lockResult] = await Promise.allSettled([
      runTx((session) => incrementAllocationRevision({
        cooperativeId,
        year: 2026,
        month: 8,
        session,
      })),
      runTx((session) => lockOpenPeriodGuard({
        cooperativeId,
        year: 2026,
        month: 8,
        session,
      })),
    ]);

    expect(lockResult.status).toBe('fulfilled');
    expect(lockResult.value.status).toBe('SETTLING');
    const guard = await SettlementBatch.findOne({ cooperativeId, year: 2026, month: 8 }).lean();
    expect(guard.status).toBe('SETTLING');
    if (incrementResult.status === 'fulfilled') {
      expect(incrementResult.value.allocationRevision).toBe(1);
      expect(guard.allocationRevision).toBe(1);
    } else {
      expect(incrementResult.reason).toMatchObject({ code: 'PERIOD_LOCKED' });
      expect(guard.allocationRevision).toBe(0);
    }
  });
});
