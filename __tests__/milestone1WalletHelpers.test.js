jest.mock('../models/SettlementBatch', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

const mongoose = require('mongoose');
const SettlementBatch = require('../models/SettlementBatch');
const ledgerTypes = require('../models/ledgerTypes');
const {
  postWalletMovements,
  runWalletTransaction,
  createWalletConflictError,
  isRetryableWalletConflict,
} = require('../utils/walletLedger');
const {
  ensurePeriodGuard,
  lockSettlementBatch,
  PeriodLockedError,
} = require('../utils/settlementPeriodGuard');
const {
  buildLedgerReplay,
  getWalletMovementAmount,
} = require('../services/milkTransactionPurgeService');

const ALL_LEDGER_TYPES = [
  'MILK_CREDIT',
  'BONUS',
  'FEED_DEBIT',
  'LOAN',
  'INTEREST',
  'PENALTY',
  'MANUAL_ADJUSTMENT',
  'REVERSAL',
  'FEED_REVERSAL_CREDIT',
  'SETTLEMENT',
  'FEED_CASH_SALE',
  'PAYMENT',
];

const WALLET_TYPES = [
  'MILK_CREDIT',
  'BONUS',
  'FEED_DEBIT',
  'LOAN',
  'INTEREST',
  'PENALTY',
  'MANUAL_ADJUSTMENT',
  'REVERSAL',
  'FEED_REVERSAL_CREDIT',
  'SETTLEMENT',
];

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  abortTransaction: jest.fn().mockResolvedValue(undefined),
  endSession: jest.fn().mockResolvedValue(undefined),
  inTransaction: jest.fn(() => false),
});

describe('Milestone 1 authoritative ledger classifier', () => {
  it('classifies every Ledger type with exactly the wallet/non-wallet split', () => {
    expect(ledgerTypes.ALL_TYPES).toEqual(expect.arrayContaining(ALL_LEDGER_TYPES));
    expect(ledgerTypes.ALL_TYPES).toHaveLength(ALL_LEDGER_TYPES.length);

    for (const type of ALL_LEDGER_TYPES) {
      const expectedWallet = WALLET_TYPES.includes(type);
      expect(ledgerTypes.isWalletLedgerType(type)).toBe(expectedWallet);
      expect(ledgerTypes.isNonWalletLedgerType(type)).toBe(!expectedWallet);
      expect(ledgerTypes.classifyLedgerType(type)).toMatchObject({
        type,
        affectsWallet: expectedWallet,
        category: expectedWallet ? expect.not.stringMatching(/non_wallet/) : 'non_wallet',
      });
    }
  });

  it('keeps legacy FEED_CASH_SALE and PAYMENT non-wallet while including REVERSAL and SETTLEMENT', () => {
    expect(ledgerTypes.WALLET_TYPES).toEqual(expect.arrayContaining(WALLET_TYPES));
    expect(ledgerTypes.WALLET_TYPES).toHaveLength(WALLET_TYPES.length);
    expect(ledgerTypes.NON_WALLET_TYPES).toEqual(expect.arrayContaining(['FEED_CASH_SALE', 'PAYMENT']));
    expect(ledgerTypes.WALLET_TYPES).not.toContain('FEED_CASH_SALE');
    expect(ledgerTypes.WALLET_TYPES).not.toContain('PAYMENT');
    expect(ledgerTypes.SETTLEABLE_TYPES).toContain('REVERSAL');
    expect(ledgerTypes.SETTLEABLE_TYPES).not.toContain('SETTLEMENT');
    expect(ledgerTypes.SETTLEABLE_TYPES).not.toContain('FEED_CASH_SALE');
    expect(ledgerTypes.SETTLEABLE_TYPES).not.toContain('PAYMENT');
  });

  it('returns signed wallet movement amounts and zero for legacy/non-wallet/unknown rows', () => {
    expect(ledgerTypes.getWalletMovementAmount('MILK_CREDIT', 125.5)).toBe(125.5);
    expect(ledgerTypes.getWalletMovementAmount('FEED_DEBIT', -40)).toBe(-40);
    expect(ledgerTypes.getWalletMovementAmount({ type: 'REVERSAL', amount: 20 })).toBe(20);
    expect(ledgerTypes.getWalletMovementAmount({ type: 'SETTLEMENT', amount: -75 })).toBe(-75);
    expect(ledgerTypes.getWalletMovementAmount({ type: 'FEED_CASH_SALE', amount: -50 })).toBe(0);
    expect(ledgerTypes.getWalletMovementAmount({ type: 'PAYMENT', amount: -10 })).toBe(0);
    expect(ledgerTypes.getWalletMovementAmount({ type: 'UNKNOWN', amount: 10 })).toBe(0);
    expect(ledgerTypes.getWalletMovementAmount({ type: 'MILK_CREDIT', amount: 'bad' })).toBe(0);
  });
});

describe('Milestone 1 wallet transaction primitives', () => {
  it('retries only transient wallet conflicts with a fresh session per attempt', async () => {
    const firstSession = makeSession();
    const secondSession = makeSession();
    const thirdSession = makeSession();
    const sessions = [firstSession, secondSession, thirdSession];
    let sessionIndex = 0;
    const sessionFactory = jest.fn(() => sessions[sessionIndex++]);
    const work = jest.fn(async (session, { attempt }) => {
      if (attempt < 3) {
        throw createWalletConflictError('write conflict');
      }
      return { session, attempt };
    });

    const result = await runWalletTransaction(work, { maxAttempts: 3, sessionFactory });

    expect(result).toEqual({ session: thirdSession, attempt: 3 });
    expect(sessionFactory).toHaveBeenCalledTimes(3);
    expect(work).toHaveBeenCalledTimes(3);
    expect(work.mock.calls.map(([, meta]) => meta.attempt)).toEqual([1, 2, 3]);
    expect(new Set(work.mock.calls.map(([session]) => session)).size).toBe(3);
    for (const attemptSession of [firstSession, secondSession]) {
      expect(attemptSession.abortTransaction).toHaveBeenCalledTimes(1);
      expect(attemptSession.commitTransaction).not.toHaveBeenCalled();
      expect(attemptSession.endSession).toHaveBeenCalledTimes(1);
    }
    expect(thirdSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(thirdSession.abortTransaction).not.toHaveBeenCalled();
    expect(thirdSession.endSession).toHaveBeenCalledTimes(1);
  });

  it('stops at the retry bound and does not retry non-transient errors', async () => {
    const conflictingSessions = [makeSession(), makeSession(), makeSession()];
    let conflictIndex = 0;
    const conflictingFactory = jest.fn(() => conflictingSessions[conflictIndex++]);
    await expect(runWalletTransaction(async () => {
      throw createWalletConflictError('still conflicting');
    }, { maxAttempts: 3, sessionFactory: conflictingFactory }))
      .rejects.toMatchObject({ code: 'WALLET_CONCURRENCY_CONFLICT', statusCode: 409 });
    expect(conflictingFactory).toHaveBeenCalledTimes(3);

    const fatalSession = makeSession();
    const fatalFactory = jest.fn(() => fatalSession);
    const fatalWork = jest.fn(async () => {
      throw new Error('not a transient conflict');
    });
    await expect(runWalletTransaction(fatalWork, { maxAttempts: 5, sessionFactory: fatalFactory }))
      .rejects.toThrow('not a transient conflict');
    expect(fatalFactory).toHaveBeenCalledTimes(1);
    expect(fatalWork).toHaveBeenCalledTimes(1);
    expect(fatalSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(fatalSession.commitTransaction).not.toHaveBeenCalled();
  });

  it('supports explicit clean aborts for replay results', async () => {
    const session = makeSession();
    const result = await runWalletTransaction(async () => ({
      __abortWalletTransaction: true,
      value: { duplicate: true },
    }), { sessionFactory: () => session });

    expect(result).toEqual({ duplicate: true });
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('recognizes Mongo/transaction conflict codes and labels as retryable', () => {
    expect(isRetryableWalletConflict({ code: 112 })).toBe(true);
    expect(isRetryableWalletConflict({ hasErrorLabel: (label) => label === 'TransientTransactionError' })).toBe(true);
    expect(isRetryableWalletConflict(new Error('Please retry your operation'))).toBe(true);
    expect(isRetryableWalletConflict({ code: 'LEDGER_IDEMPOTENCY_CONFLICT' })).toBe(false);
    expect(isRetryableWalletConflict(new Error('validation failed'))).toBe(false);
  });

  it('rejects invalid or non-wallet movements before any database write', async () => {
    await expect(postWalletMovements({ cooperativeId: 'c', farmerId: 'f', movements: [] }))
      .rejects.toThrow(/transaction session/i);
    await expect(postWalletMovements({
      cooperativeId: 'c',
      farmerId: 'f',
      session: {},
      movements: [],
    })).rejects.toThrow(/At least one wallet movement/i);
    await expect(postWalletMovements({
      cooperativeId: 'c',
      farmerId: 'f',
      session: {},
      movements: [{ type: 'FEED_CASH_SALE', amount: -10 }],
    })).rejects.toThrow(/not a wallet movement/i);
    await expect(postWalletMovements({
      cooperativeId: 'c',
      farmerId: 'f',
      session: {},
      movements: [{ type: 'PAYMENT', amount: -10 }],
    })).rejects.toThrow(/not a wallet movement/i);
    await expect(postWalletMovements({
      cooperativeId: 'c',
      farmerId: 'f',
      session: {},
      movements: [{ type: 'MILK_CREDIT', amount: Number.NaN }],
    })).rejects.toThrow(/finite/i);
    await expect(postWalletMovements({
      cooperativeId: 'c',
      farmerId: 'f',
      session: {},
      movements: [
        { type: 'MILK_CREDIT', amount: 10, idempotencyKey: 'duplicate-key' },
        { type: 'BONUS', amount: 5, idempotencyKey: 'duplicate-key' },
      ],
    })).rejects.toMatchObject({ code: 'LEDGER_IDEMPOTENCY_CONFLICT', statusCode: 409 });
  });
});

describe('Milestone 1 period guard duplicate-key handling', () => {
  const cooperativeId = new mongoose.Types.ObjectId();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('re-reads the winner when concurrent guard creation raises duplicate key', async () => {
    const existing = {
      _id: new mongoose.Types.ObjectId(),
      cooperativeId,
      year: 2026,
      month: 12,
      status: 'OPEN',
      allocationRevision: 0,
    };
    SettlementBatch.findOneAndUpdate
      .mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: 11000 }));
    SettlementBatch.findOne.mockResolvedValueOnce(existing);

    const result = await ensurePeriodGuard({ cooperativeId, year: 2026, month: 12 });

    expect(result).toBe(existing);
    expect(SettlementBatch.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(SettlementBatch.findOne).toHaveBeenCalledTimes(1);
  });

  it('bounded duplicate-key retries fail clearly if no winner can be read', async () => {
    SettlementBatch.findOneAndUpdate.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: 11000 })
    );
    SettlementBatch.findOne.mockResolvedValue(null);

    await expect(ensurePeriodGuard({ cooperativeId, year: 2026, month: 12 }))
      .rejects.toThrow(/Unable to create period guard/i);
    expect(SettlementBatch.findOneAndUpdate).toHaveBeenCalledTimes(2);
  });

  it('returns an existing row when an upsert query yields no document', async () => {
    const existing = { _id: 'guard-1', status: 'OPEN', allocationRevision: 2 };
    SettlementBatch.findOneAndUpdate.mockResolvedValueOnce(null);
    SettlementBatch.findOne.mockResolvedValueOnce(existing);

    await expect(ensurePeriodGuard({ cooperativeId, year: 2026, month: 11 }))
      .resolves.toBe(existing);
  });

  it('rejects a second lock transition with PeriodLockedError', async () => {
    SettlementBatch.findOneAndUpdate.mockResolvedValueOnce(null);
    SettlementBatch.findOne.mockResolvedValueOnce({ status: 'SETTLING' });

    await expect(lockSettlementBatch({
      batchId: 'batch-1',
      cooperativeId,
      fromStatuses: ['GENERATED'],
      session: {},
    })).rejects.toMatchObject({
      name: 'PeriodLockedError',
      code: 'PERIOD_LOCKED',
      statusCode: 409,
      batchStatus: 'SETTLING',
    });
    expect(SettlementBatch.findOneAndUpdate.mock.calls[0][0].status)
      .toEqual({ $in: ['GENERATED'] });
  });
});

describe('Milestone 1 purge/report replay compatibility', () => {
  it('replays legacy non-wallet rows as zero movement before sequenced wallet rows', () => {
    const rows = [
      {
        _id: 'legacy-milk',
        type: 'MILK_CREDIT',
        amount: 100,
        runningBalance: 100,
        timestamp: '2026-01-01T00:00:00.000Z',
      },
      {
        _id: 'legacy-cash',
        type: 'FEED_CASH_SALE',
        amount: -50,
        runningBalance: 100,
        timestamp: '2026-12-20T00:00:00.000Z',
      },
      {
        _id: 'legacy-payment',
        type: 'PAYMENT',
        amount: -10,
        runningBalance: 100,
        timestamp: '2026-06-01T00:00:00.000Z',
      },
      {
        _id: 'sequenced-adjustment',
        type: 'MANUAL_ADJUSTMENT',
        amount: -20,
        runningBalance: 80,
        timestamp: '2025-01-01T00:00:00.000Z',
        postingSeq: 1,
      },
    ];

    const replay = buildLedgerReplay({ ledgerRows: rows });

    expect(replay.blockers).toEqual([]);
    expect(replay.originalChainMismatchCount).toBe(0);
    expect(replay.openingBalance).toBe(0);
    expect(replay.existingFinalBalance).toBe(80);
    expect(replay.finalBalance).toBe(80);
    expect(replay.finalLedgerId).toBe('sequenced-adjustment');
    expect(replay.rowsToUpdate).toEqual([]);
    expect(getWalletMovementAmount({ type: 'FEED_CASH_SALE', amount: -50 })).toBe(0);
    expect(getWalletMovementAmount({ type: 'PAYMENT', amount: -10 })).toBe(0);
    expect(getWalletMovementAmount({ type: 'REVERSAL', amount: 20 })).toBe(20);
  });
});
