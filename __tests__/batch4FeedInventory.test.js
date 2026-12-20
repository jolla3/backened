jest.mock('../models/transaction', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateMany: jest.fn(),
  aggregate: jest.fn(),
}));
jest.mock('../models/inventory', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  find: jest.fn(),
  aggregate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn(), findById: jest.fn() }));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/ledger', () => ({ findOne: jest.fn(), create: jest.fn() }));
jest.mock('../services/smsService', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/transactionService', () => ({
  generateServerSeqNum: jest.fn().mockResolvedValue('SEQ-1'),
}));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/receiptFormatter', () => ({
  formatFeedReceipt: jest.fn(() => ({ sms: 'receipt sms' })),
}));
jest.mock('../utils/receiptNumberGenerator', () => ({
  generateReceiptNum: jest.fn().mockResolvedValue('RCPT-1'),
}));

const Transaction = require('../models/transaction');
const Inventory = require('../models/inventory');
const Farmer = require('../models/farmer');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const smsService = require('../services/smsService');
const { updateFarmerBalance } = require('../utils/ledgerUtils');

const feedPurchaseService = require('../services/feedPurchaseService');
const feedAnalytics = require('../analytics/feedAnalytics');

const COOP_ID = '64b000000000000000000001';
const FARMER_ID = '64b000000000000000000002';

const chain = (value, { lean = false } = {}) => {
  const promise = Promise.resolve(value);
  const obj = {
    session: jest.fn(() => obj),
    sort: jest.fn(() => obj),
    select: jest.fn(() => obj),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  if (lean) obj.lean = jest.fn(() => promise);
  return obj;
};

const session = {};

const farmer = {
  _id: FARMER_ID,
  cooperativeId: COOP_ID,
  name: 'Jane',
  farmer_code: 'F-1',
  phone: '0700000000',
  currentBalance: 10000,
};

const product = (id, price, stock = 50, category = 'Feed') => ({
  _id: id,
  name: `Product ${id}`,
  category,
  price,
  sellingPrice: price,
  stock,
  unit: 'bag',
});

describe('Batch 4 feed, budgets and inventory', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_ID, name: 'Coop', allowNegativeBalances: false }));
    Farmer.findOne.mockReturnValue(chain(farmer, { lean: true }));
    Transaction.findOne.mockReturnValue(chain(null));
    Transaction.updateMany.mockResolvedValue({});
    Inventory.findOneAndUpdate.mockResolvedValue({ _id: '64b000000000000000000011', stock: 48 });
    Ledger.create.mockImplementation(async (docs) =>
      (Array.isArray(docs) ? docs : [docs]).map((doc, index) => ({ _id: `ledger-${index}`, ...doc }))
    );
  });

  it('keeps idempotency scoped to the cooperative and returns duplicates', async () => {
    Transaction.findOne.mockReturnValue(
      chain({
        _id: 'tx-existing',
        cost: 100,
        paymentMethod: 'balance',
        wallet_balance_after: 50,
      })
    );

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: farmer._id,
        products: [{ productId: '64b000000000000000000011', quantity: 1, category: 'Feed' }],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        paymentMethod: 'balance',
        clientIdempotencyKey: 'feed-key-1',
      },
      session
    );

    const filter = Transaction.findOne.mock.calls[0][0];
    expect(filter.cooperativeId).toBe(COOP_ID);
    expect(filter.idempotency_key).toBe('feed-key-1');
    expect(result.duplicate).toBe(true);
    expect(Transaction.create).not.toHaveBeenCalled();
  });

  it('rejects a client category that does not match the product', async () => {
    Inventory.findOne.mockReturnValue(chain(product('64b000000000000000000011', 1200, 10, 'Feed')));

    await expect(
      feedPurchaseService.purchaseFeed(
        {
          farmerId: farmer._id,
          products: [{ productId: '64b000000000000000000011', quantity: 1, category: 'Medicine' }],
          adminId: 'admin-1',
          cooperativeId: COOP_ID,
          clientIdempotencyKey: 'feed-key-2',
        },
        session
      )
    ).rejects.toThrow(/category mismatch/i);
    expect(Transaction.create).not.toHaveBeenCalled();
  });

  it('decrements stock with a guarded cooperative-scoped atomic update', async () => {
    Inventory.findOne.mockReturnValue(chain(product('64b000000000000000000011', 1200, 10)));
    Transaction.create.mockImplementation(async ([doc]) => [{ _id: 'tx-1', ...doc }]);
    Ledger.findOne.mockReturnValue(chain({ runningBalance: 10000 }, { lean: true }));

    await feedPurchaseService.purchaseFeed(
      {
        farmerId: farmer._id,
        products: [{ productId: '64b000000000000000000011', quantity: 2, category: 'Feed' }],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        clientIdempotencyKey: 'feed-key-3',
      },
      session
    );

    const filter = Inventory.findOneAndUpdate.mock.calls[0][0];
    expect(filter).toMatchObject({
      _id: '64b000000000000000000011',
      cooperativeId: COOP_ID,
      stock: { $gte: 2 },
    });
    expect(Inventory.findOneAndUpdate.mock.calls[0][1].$inc.stock).toBe(-2);
  });

  it('creates one balance ledger line per purchased product', async () => {
    Inventory.findOne
      .mockReturnValueOnce(chain(product('64b000000000000000000011', 1200, 10)))
      .mockReturnValueOnce(chain(product('64b000000000000000000012', 500, 10)));
    Transaction.create
      .mockImplementationOnce(async ([doc]) => [{ _id: 'tx-1', ...doc }])
      .mockImplementationOnce(async ([doc]) => [{ _id: 'tx-2', ...doc }]);
    Ledger.findOne.mockReturnValue(chain({ runningBalance: 10000 }, { lean: true }));

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: farmer._id,
        products: [
          { productId: '64b000000000000000000011', quantity: 2, category: 'Feed' },
          { productId: '64b000000000000000000012', quantity: 1, category: 'Feed' },
        ],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        clientIdempotencyKey: 'feed-key-4',
      },
      session
    );

    const docs = Ledger.create.mock.calls[0][0];
    expect(Ledger.create.mock.calls[0][1]).toEqual({ session, ordered: true });
    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({ type: 'FEED_DEBIT', amount: -2400, transactionId: 'tx-1' });
    expect(docs[1]).toMatchObject({ type: 'FEED_DEBIT', amount: -500, transactionId: 'tx-2' });
    expect(docs[1].runningBalance).toBe(7100);
    expect(updateFarmerBalance).toHaveBeenCalledWith(farmer._id, 7100, 'ledger-1', session);
    expect(result.balanceAfter).toBe(7100);
  });

  it('records multi-product cash feed sales as ordered ledger writes without changing the farmer balance', async () => {
    Inventory.findOne
      .mockReturnValueOnce(chain(product('64b000000000000000000011', 1200, 10)))
      .mockReturnValueOnce(chain(product('64b000000000000000000012', 500, 10)));
    Transaction.create
      .mockImplementationOnce(async ([doc]) => [{ _id: 'tx-1', ...doc }])
      .mockImplementationOnce(async ([doc]) => [{ _id: 'tx-2', ...doc }]);
    Ledger.findOne.mockReturnValue(chain({ runningBalance: 10000 }, { lean: true }));

    await feedPurchaseService.purchaseFeed(
      {
        farmerId: farmer._id,
        products: [
          { productId: '64b000000000000000000011', quantity: 2, category: 'Feed' },
          { productId: '64b000000000000000000012', quantity: 1, category: 'Feed' },
        ],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        paymentMethod: 'cash',
        clientIdempotencyKey: 'feed-key-5',
      },
      session
    );

    const docs = Ledger.create.mock.calls[0][0];
    expect(Ledger.create.mock.calls[0][1]).toEqual({ session, ordered: true });
    expect(docs).toHaveLength(2);
    expect(docs[0]).toMatchObject({ type: 'FEED_CASH_SALE', amount: 2400, runningBalance: 10000 });
    expect(docs[1]).toMatchObject({ type: 'FEED_CASH_SALE', amount: 500, runningBalance: 10000 });
    expect(updateFarmerBalance).not.toHaveBeenCalled();
  });

  it('does not send SMS before commit and sends it afterwards', async () => {
    Inventory.findOne.mockReturnValue(chain(product('64b000000000000000000011', 1200, 10)));
    Transaction.create.mockImplementation(async ([doc]) => [{ _id: 'tx-1', ...doc }]);
    Ledger.findOne.mockReturnValue(chain({ runningBalance: 10000 }, { lean: true }));
    smsService.sendSMS.mockResolvedValue({ queued: true, jobId: 'job-1' });

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: farmer._id,
        products: [{ productId: '64b000000000000000000011', quantity: 1, category: 'Feed' }],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        clientIdempotencyKey: 'feed-key-6',
      },
      session
    );

    expect(smsService.sendSMS).not.toHaveBeenCalled();
    await feedPurchaseService.queuePurchaseSms(result);
    expect(smsService.sendSMS).toHaveBeenCalledWith(
      expect.objectContaining({
        to: farmer.phone,
        type: 'feed_purchase',
        idempotencyKey: 'feed_purchase:tx-1',
      })
    );
  });

  it('feed stock risk uses the Feed category and completed sales', async () => {
    Inventory.aggregate.mockResolvedValue([]);

    await feedAnalytics.getFeedStockRisk(COOP_ID);

    const pipeline = Inventory.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toMatchObject({
      category: 'Feed',
      deleted: { $ne: true },
    });
    const lookupMatch = pipeline[1].$lookup.pipeline[0].$match.$expr.$and;
    expect(lookupMatch).toEqual(
      expect.arrayContaining([
        { $eq: ['$type', 'feed'] },
        { $eq: ['$status', 'completed'] },
      ])
    );
  });

  it('feed sales trends are completed and timezone-aware', async () => {
    Transaction.aggregate.mockResolvedValue([]);

    await feedAnalytics.getFeedSalesTrends('daily', COOP_ID);

    const pipeline = Transaction.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toMatchObject({ type: 'feed', status: 'completed' });
    expect(pipeline[1].$group._id.$dateToString.timezone).toBe('Africa/Nairobi');
  });
});
