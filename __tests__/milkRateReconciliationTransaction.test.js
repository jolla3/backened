const mongoose = require('mongoose');

jest.mock('../models/farmer', () => ({ findOne: jest.fn() }));
jest.mock('../models/transaction', () => ({ find: jest.fn() }));
jest.mock('../models/ledger', () => ({ create: jest.fn() }));
jest.mock('../models/milkRateAdjustment', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const Farmer = require('../models/farmer');
const Transaction = require('../models/transaction');
const Ledger = require('../models/ledger');
const MilkRateAdjustment = require('../models/milkRateAdjustment');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { applyFarmerGroup } = require('../services/milkRateReconciliationService');

const farmerId = '64b000000000000000000001';
const cooperativeId = '64b000000000000000000002';
const reconciliationId = '64b000000000000000000003';
const targetRateVersionId = '64b000000000000000000004';
const sourceRateVersionId = '64b000000000000000000005';
const session = {
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  abortTransaction: jest.fn().mockResolvedValue(undefined),
  inTransaction: jest.fn(() => true),
  endSession: jest.fn().mockResolvedValue(undefined),
};

const query = (value) => {
  const promise = Promise.resolve(value);
  const chain = {
    select: jest.fn(() => chain),
    session: jest.fn(() => chain),
    lean: jest.fn(() => promise),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  return chain;
};

describe('milk rate reconciliation transactional adjustment writes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);

    Farmer.findOne.mockReturnValue(query({
      _id: farmerId,
      cooperativeId,
      currentBalance: 100,
    }));

    Transaction.find.mockReturnValue(query([
      {
        _id: '64b000000000000000000011',
        farmer_id: farmerId,
        litres: 10,
        payout: 520,
        rate_version_id: sourceRateVersionId,
        collectionDate: '2026-12-01',
      },
      {
        _id: '64b000000000000000000012',
        farmer_id: farmerId,
        litres: 20,
        payout: 1040,
        rate_version_id: sourceRateVersionId,
        collectionDate: '2026-12-02',
      },
    ]));

    MilkRateAdjustment.find.mockReturnValue(query([]));
    Ledger.create.mockResolvedValue([{ _id: '64b000000000000000000099' }]);
    MilkRateAdjustment.create.mockImplementation(async (docs) => docs);
    updateFarmerBalance.mockResolvedValue({ _id: farmerId });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('writes multiple delivery adjustments in ordered mode within the farmer transaction', async () => {
    const reconciliation = {
      _id: reconciliationId,
      cooperativeId,
      targetRateVersionId,
      targetRate: 55,
      collectionStartDate: '2026-12-01',
      collectionEndDate: '2026-12-31',
      reason: 'adjustment',
    };
    const candidates = [
      {
        transactionId: '64b000000000000000000011',
        sourceRateVersionId,
        sourceRate: 52,
        collectionDate: '2026-12-01',
        litres: 10,
        originalPayout: 520,
        farmerId,
      },
      {
        transactionId: '64b000000000000000000012',
        sourceRateVersionId,
        sourceRate: 52,
        collectionDate: '2026-12-02',
        litres: 20,
        originalPayout: 1040,
        farmerId,
      },
    ];

    const result = await applyFarmerGroup({
      reconciliation,
      farmerId,
      candidates,
      developerId: 'developer-test-id',
    });

    expect(result).toMatchObject({
      processed: true,
      adjustedTransactionCount: 2,
      litres: 30,
      amountCredited: 90,
    });
    expect(Ledger.create).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({
        amount: 90,
        type: 'MANUAL_ADJUSTMENT',
        runningBalance: 190,
        postingSeq: 1,
      })]),
      { session, ordered: true },
    );
    expect(MilkRateAdjustment.create).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ transactionId: '64b000000000000000000011', amount: 30 }),
        expect.objectContaining({ transactionId: '64b000000000000000000012', amount: 60 }),
      ]),
      { session, ordered: true },
    );
    expect(updateFarmerBalance).toHaveBeenCalledWith(
      farmerId,
      190,
      '64b000000000000000000099',
      session,
      { cooperativeId, currentBalance: 100, lastLedgerId: null },
      { lastPostingSeq: 1 },
    );
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });
});
