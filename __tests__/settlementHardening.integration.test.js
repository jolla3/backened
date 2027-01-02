const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const Cooperative = require('../models/cooperative');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const SettlementBatch = require('../models/SettlementBatch');
const Settlement = require('../models/settlement');
const AuditLog = require('../models/auditLog');

const { postWalletMovements, runWalletTransaction } = require('../utils/walletLedger');
const settlementService = require('../services/settlementService');

jest.setTimeout(240000);

let replSet;

const TX_OPTS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

const oid = () => new mongoose.Types.ObjectId();

const createBase = async () => {
  const userId = oid();
  const coop = await Cooperative.create({
    name: `Settlement Hardening ${Math.random().toString(36).slice(2, 8)}`,
    registrationNumber: `REG-${Math.random().toString(36).slice(2, 10)}`,
    allowNegativeBalances: true,
    feedClosingDay: 22,
    smsEnabled: false,
  });
  return { coop, userId };
};

const createFarmer = async (coop, name, openingBalance = 0) => Farmer.create({
  name,
  farmer_code: `F${Math.random().toString(36).slice(2, 7)}`,
  cooperativeId: coop._id,
  isActive: true,
  currentBalance: openingBalance,
});

const postMilk = async ({ coop, farmer, userId, date = '2025-12-05', amount }) => (
  runWalletTransaction(async (session) => postWalletMovements({
    cooperativeId: coop._id,
    farmerId: farmer._id,
    session,
    allowNegativeBalance: true,
    movements: [{
      type: 'MILK_CREDIT',
      amount,
      description: `Milk ${date}`,
      reference: `MILK-${date}-${Math.random().toString(36).slice(2, 8)}`,
      createdBy: userId,
      timestamp: new Date(`${date}T09:00:00+03:00`),
      businessDate: date,
      metadata: { litres: 100, businessDate: date },
    }],
  }), { maxAttempts: 10, txOptions: TX_OPTS, retryBaseDelayMs: 10, retryMaxDelayMs: 120 })
);

const generateAndApprove = async ({ coop, userId, year = 2025, month = 12 }) => {
  const generated = await settlementService.generateSettlements(coop._id, year, month, userId);
  const batchId = generated.batch._id;
  await settlementService.approveBatch(batchId, userId, coop._id);
  return { batchId, generated };
};

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replSet.getUri('settlement_hardening'));
  await Promise.all([
    Cooperative.init(),
    Farmer.init(),
    Ledger.init(),
    SettlementBatch.init(),
    Settlement.init(),
    AuditLog.init(),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    Cooperative.deleteMany({}),
    Farmer.deleteMany({}),
    Ledger.deleteMany({}),
    SettlementBatch.deleteMany({}),
    Settlement.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
  jest.restoreAllMocks();
});

describe('settlement production hardening integration', () => {
  it('concurrent duplicate settlement requests and a concurrent next-period credit settle exactly once', async () => {
    const { coop, userId } = await createBase();
    const farmers = [];
    const amounts = [1000, 2000, 3000];
    for (let i = 0; i < amounts.length; i += 1) {
      const farmer = await createFarmer(coop, `Farmer ${i}`);
      farmers.push(farmer);
      await postMilk({ coop, farmer, userId, amount: amounts[i] });
    }
    const { batchId, generated } = await generateAndApprove({ coop, userId });

    const [firstSettle, secondSettle, janCredit] = await Promise.all([
      settlementService.settleBatch(batchId, userId, coop._id, null, { correlationId: 'settle-concurrent-a' }),
      settlementService.settleBatch(batchId, userId, coop._id, null, { correlationId: 'settle-concurrent-b' }),
      postMilk({
        coop,
        farmer: farmers[0],
        userId,
        date: '2026-01-05',
        amount: 500,
      }),
    ]);

    expect(firstSettle.success).toBe(true);
    expect(secondSettle.success).toBe(true);
    expect(janCredit.newBalance).toBeGreaterThanOrEqual(0);
    expect((await settlementService.settleBatch(batchId, userId, coop._id)).idempotentReplay).toBe(true);

    const batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('SETTLED');
    expect(batch.totalFarmers).toBe(3);
    expect(batch.totalSettledFarmers).toBe(3);
    expect(batch.totalMismatchedFarmers).toBe(0);
    expect(batch.totalPayableToFarmers).toBe(6000);
    expect(batch.totalPayable).toBe(6000);
    expect(batch.totalNetPayable).toBe(6000);
    expect(batch.settledAt).toBeTruthy();

    const settlements = await Settlement.find({
      batchId: generated.batch._id,
      cooperativeId: coop._id,
    }).sort({ _id: 1 }).lean();
    expect(settlements).toHaveLength(3);
    expect(settlements.every((s) => s.status === 'SETTLED')).toBe(true);
    expect(settlements.every((s) => s.ledgerEntryId)).toBe(true);
    expect(settlements.reduce((sum, s) => sum + s.settlementAmount, 0)).toBe(6000);

    const settlementRows = await Ledger.find({
      cooperativeId: coop._id,
      batchId: generated.batch._id,
      type: 'SETTLEMENT',
    }).lean();
    expect(settlementRows).toHaveLength(3);
    expect(new Set(settlementRows.map((row) => String(row.settlementId))).size).toBe(3);
    expect(new Set(settlementRows.map((row) => row.idempotencyKey)).size).toBe(3);
    for (const settlement of settlements) {
      const row = settlementRows.find((r) => String(r.settlementId) === String(settlement._id));
      expect(row).toBeTruthy();
      expect(row.amount).toBe(-settlement.settlementAmount);
      expect(row.idempotencyKey).toBe(`SETTLEMENT:${coop._id}:${settlement._id}`);
      expect(String(settlement.ledgerEntryId)).toBe(String(row._id));
    }
    expect(settlementRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-6000);

    const updatedFarmers = await Farmer.find({ cooperativeId: coop._id }).lean();
    expect(updatedFarmers.map((f) => f.currentBalance).sort((a, b) => a - b)).toEqual([0, 0, 500]);
    expect(updatedFarmers.reduce((sum, f) => sum + f.currentBalance, 0)).toBe(500);
    const allLedgers = await Ledger.find({ cooperativeId: coop._id }).lean();
    expect(allLedgers.reduce((sum, row) => sum + row.amount, 0)).toBe(500);
    for (const farmer of updatedFarmers) {
      const rows = allLedgers
        .filter((row) => String(row.farmerId) === String(farmer._id))
        .sort((a, b) => a.postingSeq - b.postingSeq);
      const expectedSeq = rows.length;
      expect(rows.map((row) => row.postingSeq)).toEqual(
        Array.from({ length: expectedSeq }, (_, index) => index + 1)
      );
      expect(farmer.lastPostingSeq).toBe(expectedSeq);
      expect(rows[rows.length - 1].runningBalance).toBe(farmer.currentBalance);
    }

    expect(await AuditLog.countDocuments({
      action: 'SETTLEMENT_BATCH_SETTLING_STARTED',
      'metadata.batchId': generated.batch._id,
    })).toBe(1);
    expect(await AuditLog.countDocuments({
      action: 'SETTLEMENT_BATCH_SETTLED',
      'metadata.batchId': generated.batch._id,
    })).toBe(1);
  });

  it('audit failure during lock rolls back the lock and settlement can be retried safely', async () => {
    const { coop, userId } = await createBase();
    const farmer = await createFarmer(coop, 'Audit Failure Farmer');
    await postMilk({ coop, farmer, userId, amount: 1000 });
    const { batchId, generated } = await generateAndApprove({ coop, userId });

    const spy = jest.spyOn(AuditLog, 'create')
      .mockRejectedValueOnce(new Error('audit sink unavailable'));
    await expect(
      settlementService.settleBatch(batchId, userId, coop._id)
    ).rejects.toThrow('audit sink unavailable');
    spy.mockRestore();

    let batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('APPROVED');
    expect(batch.settlingStartedAt).toBeUndefined();
    let settlement = await Settlement.findById(
      (await Settlement.findOne({ batchId: generated.batch._id }).lean())._id
    ).lean();
    expect(settlement.status).toBe('GENERATED');
    expect(settlement.ledgerEntryId).toBeUndefined();
    expect(await Ledger.countDocuments({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    })).toBe(0);
    expect((await Farmer.findById(farmer._id).lean()).currentBalance).toBe(1000);
    expect(await AuditLog.countDocuments({
      action: 'SETTLEMENT_BATCH_SETTLING_STARTED',
      'metadata.batchId': generated.batch._id,
    })).toBe(0);

    const retried = await settlementService.settleBatch(batchId, userId, coop._id);
    expect(retried.success).toBe(true);
    batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('SETTLED');
    settlement = await Settlement.findOne({ batchId: generated.batch._id }).lean();
    expect(settlement.status).toBe('SETTLED');
    expect(await Ledger.countDocuments({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    })).toBe(1);
    expect((await Farmer.findById(farmer._id).lean()).currentBalance).toBe(0);
  });

  it('audit failure during finalize keeps committed per-farmer work resumable without duplicate ledger rows', async () => {
    const { coop, userId } = await createBase();
    const farmerA = await createFarmer(coop, 'Finalize Audit A');
    const farmerB = await createFarmer(coop, 'Finalize Audit B');
    await postMilk({ coop, farmer: farmerA, userId, amount: 1000 });
    await postMilk({ coop, farmer: farmerB, userId, amount: 2000 });
    const { batchId, generated } = await generateAndApprove({ coop, userId });

    const originalCreate = AuditLog.create.bind(AuditLog);
    let auditCalls = 0;
    const spy = jest.spyOn(AuditLog, 'create').mockImplementation((docs, options, ...rest) => {
      auditCalls += 1;
      if (auditCalls === 2) {
        return Promise.reject(new Error('finalize audit failed'));
      }
      return originalCreate(docs, options, ...rest);
    });

    await expect(
      settlementService.settleBatch(batchId, userId, coop._id)
    ).rejects.toThrow('finalize audit failed');
    spy.mockRestore();

    let batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('SETTLING');
    expect(batch.totalSettledFarmers).toBe(0);
    const settlementsAfterFailure = await Settlement.find({
      batchId: generated.batch._id,
    }).lean();
    expect(settlementsAfterFailure).toHaveLength(2);
    expect(settlementsAfterFailure.every((s) => s.status === 'SETTLED')).toBe(true);
    expect(await Ledger.countDocuments({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    })).toBe(2);
    expect((await Farmer.findById(farmerA._id).lean()).currentBalance).toBe(0);
    expect((await Farmer.findById(farmerB._id).lean()).currentBalance).toBe(0);
    expect(await AuditLog.countDocuments({
      action: 'SETTLEMENT_BATCH_SETTLED',
      'metadata.batchId': generated.batch._id,
    })).toBe(0);

    const resumed = await settlementService.settleBatch(batchId, userId, coop._id);
    expect(resumed.success).toBe(true);
    batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('SETTLED');
    expect(batch.totalSettledFarmers).toBe(2);
    expect(batch.totalPayableToFarmers).toBe(3000);
    expect(await Ledger.countDocuments({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    })).toBe(2);
    expect(await AuditLog.countDocuments({
      action: 'SETTLEMENT_BATCH_SETTLED',
      'metadata.batchId': generated.batch._id,
    })).toBe(1);
    expect((await Farmer.findById(farmerA._id).lean()).currentBalance).toBe(0);
    expect((await Farmer.findById(farmerB._id).lean()).currentBalance).toBe(0);
  });

  it('mismatch creates a partial settlement that resumes to full settlement after reconciliation', async () => {
    const { coop, userId } = await createBase();
    const farmerA = await createFarmer(coop, 'Partial Resolve A');
    const farmerB = await createFarmer(coop, 'Partial Resolve B');
    await postMilk({ coop, farmer: farmerA, userId, amount: 1000 });
    await postMilk({ coop, farmer: farmerB, userId, amount: 2000 });
    const { batchId, generated } = await generateAndApprove({ coop, userId });

    await Farmer.updateOne({ _id: farmerB._id }, { $set: { currentBalance: 1999 } });

    const partial = await settlementService.settleBatch(batchId, userId, coop._id);
    expect(partial.success).toBe(true);
    expect(partial.settledCount).toBe(1);
    expect(partial.mismatchCount).toBe(1);
    let batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('PARTIALLY_SETTLED');
    expect(batch.totalFarmers).toBe(2);
    expect(batch.totalSettledFarmers).toBe(1);
    expect(batch.totalMismatchedFarmers).toBe(1);
    expect(batch.totalPayableToFarmers).toBe(1000);
    expect(batch.totalPayable).toBe(1000);

    let settlementA = await Settlement.findOne({
      batchId: generated.batch._id,
      farmerId: farmerA._id,
    }).lean();
    let settlementB = await Settlement.findOne({
      batchId: generated.batch._id,
      farmerId: farmerB._id,
    }).lean();
    expect(settlementA.status).toBe('SETTLED');
    expect(settlementB.status).toBe('MISMATCH');
    expect(settlementB.generationMismatch).toBe(true);
    expect(settlementB.generationDifference).toBe(1);
    expect(settlementB.ledgerEntryId).toBeUndefined();
    expect(await Ledger.countDocuments({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    })).toBe(1);
    expect((await Farmer.findById(farmerB._id).lean()).currentBalance).toBe(1999);

    await Farmer.updateOne({ _id: farmerB._id }, { $set: { currentBalance: 2000 } });
    const resumed = await settlementService.settleBatch(batchId, userId, coop._id);
    expect(resumed.success).toBe(true);
    expect(resumed.settledCount).toBe(1);
    expect(resumed.mismatchCount).toBe(0);

    batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('SETTLED');
    expect(batch.totalSettledFarmers).toBe(2);
    expect(batch.totalMismatchedFarmers).toBe(0);
    expect(batch.totalPayableToFarmers).toBe(3000);
    expect(batch.totalNetPayable).toBe(3000);
    settlementA = await Settlement.findOne({
      batchId: generated.batch._id,
      farmerId: farmerA._id,
    }).lean();
    settlementB = await Settlement.findOne({
      batchId: generated.batch._id,
      farmerId: farmerB._id,
    }).lean();
    expect(settlementA.status).toBe('SETTLED');
    expect(settlementB.status).toBe('SETTLED');
    expect(settlementB.generationMismatch).toBe(false);
    expect(settlementB.generationDifference).toBe(0);

    const settlementLedgers = await Ledger.find({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    }).lean();
    expect(settlementLedgers).toHaveLength(2);
    expect(settlementLedgers.reduce((sum, row) => sum + row.amount, 0)).toBe(-3000);
    expect(settlementLedgers.every((row) => row.idempotencyKey)).toBe(true);
    expect((await Farmer.findById(farmerA._id).lean()).currentBalance).toBe(0);
    expect((await Farmer.findById(farmerB._id).lean()).currentBalance).toBe(0);
  });

  it('resumes a batch left in SETTLING before any farmer was processed', async () => {
    const { coop, userId } = await createBase();
    const farmer = await createFarmer(coop, 'Crash Resume Farmer');
    await postMilk({ coop, farmer, userId, amount: 1500 });
    const { batchId, generated } = await generateAndApprove({ coop, userId });
    await SettlementBatch.updateOne(
      { _id: batchId },
      { $set: { status: 'SETTLING', settlingStartedAt: new Date(), settlingStartedBy: userId } }
    );

    const result = await settlementService.settleBatch(batchId, userId, coop._id);
    expect(result.success).toBe(true);
    const batch = await SettlementBatch.findById(batchId).lean();
    expect(batch.status).toBe('SETTLED');
    expect(batch.totalSettledFarmers).toBe(1);
    expect(batch.totalPayableToFarmers).toBe(1500);
    const settlement = await Settlement.findOne({ batchId: generated.batch._id }).lean();
    expect(settlement.status).toBe('SETTLED');
    expect(await Ledger.countDocuments({
      cooperativeId: coop._id,
      type: 'SETTLEMENT',
    })).toBe(1);
    expect((await Farmer.findById(farmer._id).lean()).currentBalance).toBe(0);
  });

  it('blocks override approval while the batch is actively SETTLING', async () => {
    const { coop, userId } = await createBase();
    const farmer = await createFarmer(coop, 'Override Lock Farmer');
    await postMilk({ coop, farmer, userId, amount: 1000 });
    const { batchId, generated } = await generateAndApprove({ coop, userId });
    await SettlementBatch.updateOne({ _id: batchId }, { $set: { status: 'SETTLING' } });
    const settlement = await Settlement.findOne({ batchId: generated.batch._id }).lean();
    const requester = oid();
    const approver = oid();
    await settlementService.requestSettlementOverride(
      settlement._id,
      requester,
      'Check lock order',
      coop._id
    );
    await expect(settlementService.approveSettlementOverride(
      settlement._id,
      approver,
      'KEEP_ORIGINAL',
      null,
      'should be blocked while settling',
      coop._id
    )).rejects.toMatchObject({ code: 'PERIOD_LOCKED', statusCode: 409 });
  });
});
