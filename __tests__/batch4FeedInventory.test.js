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
jest.mock('../models/feedRecoveryAllocation', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/SettlementBatch', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../models/settlement', () => ({
  findOne: jest.fn(),
}));
jest.mock('../services/smsService', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/transactionService', () => ({
  generateServerSeqNum: jest.fn().mockResolvedValue('SEQ-1'),
}));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/receiptFormatter', () => ({
  formatFeedReceipt: jest.fn(() => ({ sms: 'receipt sms', printable: 'FEED PURCHASE RECEIPT\nCollected by: Jane Doe' })),
}));
jest.mock('../utils/receiptNumberGenerator', () => ({
  generateReceiptNum: jest.fn().mockResolvedValue('RCPT-1'),
}));

const Transaction = require('../models/transaction');
const Inventory = require('../models/inventory');
const Farmer = require('../models/farmer');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const SettlementBatch = require('../models/SettlementBatch');
const smsService = require('../services/smsService');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { formatFeedReceipt } = require('../utils/receiptFormatter');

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
    lean: jest.fn(() => promise),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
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
    FeedRecoveryAllocation.findOne.mockReturnValue(chain(null));
    FeedRecoveryAllocation.create.mockImplementation(async ([doc]) => [{ _id: 'alloc-1', ...doc }]);
    SettlementBatch.findOneAndUpdate.mockReturnValue(chain({ _id: 'batch-1', status: 'OPEN', allocationRevision: 1 }));
    SettlementBatch.findOne.mockReturnValue(chain({ _id: 'batch-1', status: 'OPEN', allocationRevision: 1 }));
    Inventory.findOneAndUpdate.mockResolvedValue({ _id: '64b000000000000000000011', stock: 48 });
    Ledger.create.mockImplementation(async (docs) =>
      (Array.isArray(docs) ? docs : [docs]).map((doc, index) => ({ _id: `ledger-${index}`, ...doc }))
    );
    updateFarmerBalance.mockResolvedValue({ _id: farmer._id });
  });

  it('keeps idempotency scoped to the cooperative and returns duplicates', async () => {
    const existing = {
      _id: 'tx-existing',
      cost: 100,
      paymentMethod: 'balance',
      wallet_balance_before: 150,
      wallet_balance_after: 50,
      product_id: '64b000000000000000000011',
      quantity: 1,
      receipt_num: 'RCPT-OLD',
      purchaseId: 'purchase-old',
      collectedBy: 'Jane Doe',
      timestamp_server: new Date('2026-12-17T08:00:00.000Z'),
    };
    Transaction.findOne.mockReturnValue(chain(existing));
    Transaction.find.mockReturnValue(chain([existing], { lean: true }));
    Inventory.find.mockReturnValue(chain([
      product('64b000000000000000000011', 100, 10),
    ], { lean: true }));

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: farmer._id,
        products: [{ productId: '64b000000000000000000011', quantity: 1, category: 'Feed' }],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        collectedBy: 'Jane Doe',
        paymentMethod: 'balance',
        clientIdempotencyKey: 'feed-key-1',
      },
      session
    );

    const filter = Transaction.findOne.mock.calls[0][0];
    expect(filter.cooperativeId).toBe(COOP_ID);
    expect(filter.idempotency_key).toBe('feed-key-1');
    expect(result.duplicate).toBe(true);
    expect(result.purchaseId).toBe('purchase-old');
    expect(result.receiptNumber).toBe('RCPT-OLD');
    expect(result.collectedBy).toBe('Jane Doe');
    expect(result.receipt.printable).toContain('Collected by: Jane Doe');
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Inventory.findOneAndUpdate).not.toHaveBeenCalled();
    expect(Ledger.create).not.toHaveBeenCalled();
  });

  it('requires a physical recipient before creating feed transactions', async () => {
    await expect(
      feedPurchaseService.purchaseFeed(
        {
          farmerId: farmer._id,
          products: [{ productId: '64b000000000000000000011', quantity: 1, category: 'Feed' }],
          adminId: 'admin-1',
          cooperativeId: COOP_ID,
          collectedBy: '   ',
          clientIdempotencyKey: 'feed-key-no-recipient',
        },
        session
      )
    ).rejects.toThrow(/collected by is required/i);
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Inventory.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('formats a printable feed receipt while preserving the existing SMS text', () => {
    const actualFormatter = jest.requireActual('../utils/receiptFormatter');
    const receipt = actualFormatter.formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-001',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [
        { productName: 'Dairy Meal', quantity: 2, unit: 'bag', unitPrice: 1800, lineTotal: 3600 },
        { productName: 'Calf Pellets', quantity: 1, unit: 'bag', unitPrice: 950, lineTotal: 950 },
      ],
      total: 4550,
      walletBalance: 12000,
      paymentMethod: 'balance',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
    });

    expect(receipt.sms).toBe([
      'MERU DAIRY',
      'Jane Farmer #F-100',
      'FDR-001',
      'Dairy Meal 2 bag @ KES 1,800',
      'Calf Pellets 1 bag @ KES 950',
      'Total KES 4,550',
      'Wallet KES 12,000',
    ].join('\n'));
    expect(receipt.printable).toContain('FEED RECEIPT');
    expect(receipt.printable).toContain('Dairy Meal 2 bag @1,800=3,600');
    expect(receipt.printable).toContain('Calf Pellets 1 bag @950=950');
    expect(receipt.printable).toContain('TOTAL KES 4,550');
    expect(receipt.printable).toContain('PAID: BALANCE');
    expect(receipt.printable).toContain('WALLET KES 12,000');
    expect(receipt.printable).toContain('COLLECTED: Peter Receiver');
    expect(receipt.printable).not.toContain('Unit price:');
    expect(receipt.printable).not.toContain('Line total:');
    expect(receipt.printable.split('\n').every((line) => line.length <= 32)).toBe(true);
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
          collectedBy: 'Jane Doe',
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
        collectedBy: 'Jane Doe',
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

  it('creates one deferred-debt allocation per balance-funded product without wallet debit', async () => {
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
        collectedBy: 'Jane Doe',
        clientIdempotencyKey: 'feed-key-4',
      },
      session
    );

    const transactionLines = Transaction.create.mock.calls.map(([docs]) => docs[0]);
    expect(transactionLines).toHaveLength(2);
    expect(transactionLines.every((line) => line.collectedBy === 'Jane Doe')).toBe(true);
    expect(transactionLines[0]).toMatchObject({ productName: 'Product 64b000000000000000000011', unit: 'bag' });
    expect(transactionLines.every((line) => line.feedAccountingModel === 'DEFERRED_DEBT')).toBe(true);
    expect(transactionLines.every((line) => line.balanceAdjusted === false)).toBe(true);
    expect(formatFeedReceipt).toHaveBeenCalledWith(expect.objectContaining({
      collectedBy: 'Jane Doe',
      paymentMethod: 'balance',
      items: expect.arrayContaining([expect.objectContaining({ lineTotal: 2400 })]),
    }));

    expect(Ledger.create).not.toHaveBeenCalled();
    expect(updateFarmerBalance).not.toHaveBeenCalled();
    const allocations = FeedRecoveryAllocation.create.mock.calls.map(([docs]) => docs[0]);
    expect(allocations).toHaveLength(2);
    expect(allocations[0]).toMatchObject({
      transactionId: 'tx-1',
      amount: 2400,
      delta: 2400,
      kind: 'ORIGINAL',
      status: 'PLANNED',
    });
    expect(allocations[1]).toMatchObject({
      transactionId: 'tx-2',
      amount: 500,
      delta: 500,
      kind: 'ORIGINAL',
      status: 'PLANNED',
    });
    expect(result.balanceAfter).toBe(10000);
    expect(result.outstandingFeedDebt).toBe(2900);
    expect(result.walletUnchanged).toBe(true);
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
        collectedBy: 'Jane Doe',
        paymentMethod: 'cash',
        clientIdempotencyKey: 'feed-key-5',
      },
      session
    );

    expect(Ledger.create).not.toHaveBeenCalled();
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
        collectedBy: 'Jane Doe',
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
