jest.mock('../models/transaction', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn() }));
jest.mock('../models/porter', () => ({ findOne: jest.fn(), updateOne: jest.fn() }));
jest.mock('../models/inventory', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/ledger', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../services/transactionService', () => ({
  getActiveRateVersion: jest.fn(),
}));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/purgedTransactionGuard', () => ({
  assertNotPurgedIdempotencyKey: jest.fn().mockResolvedValue(undefined),
}));

const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Inventory = require('../models/inventory');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const { getActiveRateVersion } = require('../services/transactionService');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { reconcileDeltas } = require('../services/syncService');

const chain = (value) => {
  const promise = Promise.resolve(value);
  const obj = {
    session: jest.fn(() => obj),
    sort: jest.fn(() => obj),
    select: jest.fn(() => obj),
    lean: jest.fn(() => promise),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  return obj;
};

const session = {
  inTransaction: () => true,
  endSession: jest.fn(),
};

const cooperative = {
  _id: 'coop-1',
  name: 'Meru Dairy',
  allowNegativeBalances: false,
  feedClosingDay: 22,
};

const farmer = {
  _id: 'farmer-1',
  cooperativeId: 'coop-1',
  farmer_code: 'F-100',
  name: 'Jane Farmer',
  phone: '0700000000',
  currentBalance: 100,
};

describe('Offline sync collection metadata and feed snapshots', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cooperative.feedClosingDay = 22;
    Cooperative.findById.mockReturnValue(chain(cooperative));
    getActiveRateVersion.mockResolvedValue({ rate: 50, rate_version_id: 'server-rate-1' });
    Farmer.findOne.mockReturnValue(chain(farmer));
    Transaction.findOne.mockReturnValue(chain(null));
    Transaction.updateOne.mockResolvedValue({});
    Ledger.create.mockResolvedValue([{ _id: 'ledger-1' }]);
    updateFarmerBalance.mockResolvedValue({ _id: 'farmer-1' });
    Inventory.findOneAndUpdate.mockResolvedValue({ _id: 'product-1', stock: 8 });
    Transaction.create.mockImplementation(async ([doc]) => [{
      _id: doc.type === 'feed' ? 'tx-feed-1' : 'tx-milk-1',
      ...doc,
    }]);
  });

  it('rejects collection date/shift mismatches and invalid audit metadata per delta', async () => {
    const timestamp = '2026-12-22T21:30:00.000Z'; // 2026-12-23 00:30 Nairobi
    const result = await reconcileDeltas(
      [
        {
          idempotency_key: 'bad-date',
          type: 'milk',
          farmer_id: 'farmer-1',
          litres: 4,
          collectionTime: timestamp,
          collectionDate: '2026-12-22',
          collectionShift: 'AM',
        },
        {
          idempotency_key: 'bad-shift',
          type: 'milk',
          farmer_id: 'farmer-1',
          litres: 4,
          collectionTime: timestamp,
          collectionDate: '2026-12-23',
          collectionShift: 'PM',
        },
        {
          idempotency_key: 'bad-rate',
          type: 'milk',
          farmer_id: 'farmer-1',
          litres: 4,
          rate_snapshot: -5,
        },
        {
          idempotency_key: 'bad-client',
          type: 'milk',
          farmer_id: 'farmer-1',
          litres: 4,
          clientId: 'x'.repeat(161),
        },
      ],
      'coop-1',
      session,
      { actorId: 'user-1' }
    );

    expect(result.results).toEqual([]);
    expect(result.conflicts).toEqual([
      { idempotency_key: 'bad-date', reason: 'collection_date_mismatch' },
      { idempotency_key: 'bad-shift', reason: 'collection_shift_mismatch' },
      { idempotency_key: 'bad-rate', reason: 'invalid_rate_snapshot' },
      { idempotency_key: 'bad-client', reason: 'invalid_client_id' },
    ]);
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Ledger.create).not.toHaveBeenCalled();
    expect(updateFarmerBalance).not.toHaveBeenCalled();
  });

  it('persists matching collection metadata while using the authoritative server rate', async () => {
    const result = await reconcileDeltas(
      [{
        idempotency_key: 'milk-valid-1',
        type: 'milk',
        farmer_id: 'farmer-1',
        receipt_num: 'SYNC-MILK-1',
        litres: 5,
        collectionTime: '2026-12-22T21:30:00.000Z',
        collectionDate: '2026-12-23',
        collectionShift: 'AM',
        rate_snapshot: 40,
        rate_version_id: 'client-rate-1',
        client_id: 'client-uuid-1',
      }],
      'coop-1',
      session,
      { actorId: 'user-1' }
    );

    expect(result.conflicts).toEqual([]);
    expect(getActiveRateVersion).toHaveBeenCalledWith('coop-1', 'milk', '2026-12-23');
    const doc = Transaction.create.mock.calls[0][0][0];
    expect(doc).toMatchObject({
      type: 'milk',
      receipt_num: 'SYNC-MILK-1',
      litres: 5,
      payout: 250,
      collectionDate: '2026-12-23',
      collectionShift: 'AM',
      clientRateSnapshot: 40,
      clientRateVersionId: 'client-rate-1',
      clientId: 'client-uuid-1',
      rate_version_id: 'server-rate-1',
    });
    expect(Ledger.create).toHaveBeenCalledWith(
      [expect.objectContaining({
        type: 'MILK_CREDIT',
        amount: 250,
        runningBalance: 350,
        postingSeq: 1,
      })],
      { session, ordered: true }
    );
    expect(updateFarmerBalance).toHaveBeenCalledWith(
      'farmer-1',
      350,
      'ledger-1',
      session,
      { cooperativeId: 'coop-1', currentBalance: 100, lastLedgerId: null },
      { lastPostingSeq: 1 }
    );
    expect(result.results[0]).toMatchObject({
      idempotency_key: 'milk-valid-1',
      status: 'success',
    });
  });

  it('snapshots the configured feed period and cash receipt without changing the wallet balance', async () => {
    cooperative.feedClosingDay = 5;
    Inventory.findOne.mockReturnValue(chain({
      _id: 'product-1',
      name: 'Dairy Meal',
      category: 'Feed',
      unit: 'bag',
      price: 1200,
      sellingPrice: 1200,
      stock: 10,
    }));

    const result = await reconcileDeltas(
      [{
        idempotency_key: 'feed-sync-1',
        type: 'feed',
        farmer_id: 'farmer-1',
        product_id: 'product-1',
        quantity: 2,
        price: 1,
        receipt_num: 'SYNC-FEED-1',
        paymentMethod: 'cash',
        collectedBy: '  Receiver One  ',
        timestamp_local: '2026-12-22T21:30:00.000Z',
      }],
      'coop-1',
      session,
      { actorId: 'user-1' }
    );

    expect(result.conflicts).toEqual([]);
    const doc = Transaction.create.mock.calls[0][0][0];
    expect(doc).toMatchObject({
      type: 'feed',
      receipt_num: 'SYNC-FEED-1',
      quantity: 2,
      cost: 2400,
      paymentMethod: 'cash',
      balanceAdjusted: false,
      collectionDate: '2026-12-23',
      collectionShift: 'AM',
      productName: 'Dairy Meal',
      unit: 'bag',
      collectedBy: 'Receiver One',
      feedPeriod: {
        closingDay: 5,
        businessDate: '2026-12-23',
        periodKey: '2027-01-05',
        periodStart: '2026-12-06',
        periodEnd: '2027-01-05',
        periodEndExclusive: '2027-01-06',
      },
    });
    expect(doc.timestamp_local.toISOString()).toBe('2026-12-22T21:30:00.000Z');
    expect(Ledger.create).not.toHaveBeenCalled();
    expect(updateFarmerBalance).not.toHaveBeenCalled();

    const receiptUpdate = Transaction.updateOne.mock.calls
      .map((call) => call[1].$set)
      .find((set) => set.receiptSnapshot);
    expect(receiptUpdate.receiptSnapshot).toMatchObject({
      cooperativeName: 'Meru Dairy',
      receiptNumber: 'SYNC-FEED-1',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      total: 2400,
      walletBalance: 100,
      paymentMethod: 'cash',
      collectedBy: 'Receiver One',
      transactionReference: 'tx-feed-1',
    });
    expect(receiptUpdate.receiptSnapshot.items).toEqual([{
      productName: 'Dairy Meal',
      quantity: 2,
      unit: 'bag',
      category: 'Feed',
      unitPrice: 1200,
      lineTotal: 2400,
    }]);
  });
});
