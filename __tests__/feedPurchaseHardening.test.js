jest.mock('../models/transaction', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateMany: jest.fn(),
}));
jest.mock('../models/inventory', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  find: jest.fn(),
}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn() }));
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
jest.mock('../services/transactionService', () => ({ generateServerSeqNum: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/receiptNumberGenerator', () => ({ generateReceiptNum: jest.fn() }));

const Transaction = require('../models/transaction');
const Inventory = require('../models/inventory');
const Farmer = require('../models/farmer');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const SettlementBatch = require('../models/SettlementBatch');
const smsService = require('../services/smsService');
const transactionService = require('../services/transactionService');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const feedPurchaseService = require('../services/feedPurchaseService');

const COOP_ID = '64b000000000000000000001';
const FARMER_ID = '64b000000000000000000002';
const PRODUCT_A = '64b000000000000000000011';
const PRODUCT_B = '64b000000000000000000012';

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

const product = (id, name, price, stock = 10) => ({
  _id: id,
  name,
  category: 'Feed',
  price,
  sellingPrice: price,
  stock,
  unit: 'bag',
});

const farmer = {
  _id: FARMER_ID,
  cooperativeId: COOP_ID,
  name: 'Jane Farmer',
  farmer_code: 'F-100',
  phone: '0700000000',
  currentBalance: 10000,
};

describe('Feed purchase idempotency and receipt snapshots', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-22T21:30:00.000Z')); // 2026-12-23 00:30 Nairobi
    Cooperative.findById.mockReturnValue(chain({
      _id: COOP_ID,
      name: 'Meru Dairy Cooperative',
      allowNegativeBalances: false,
      feedClosingDay: 25,
    }));
    Farmer.findOne.mockReturnValue(chain(farmer));
    Transaction.findOne.mockReturnValue(chain(null));
    Transaction.updateMany.mockResolvedValue({});
    FeedRecoveryAllocation.findOne.mockReturnValue(chain(null));
    FeedRecoveryAllocation.create.mockImplementation(async ([doc]) => [{ _id: 'alloc-1', ...doc }]);
    SettlementBatch.findOneAndUpdate.mockReturnValue(chain({ _id: 'batch-1', status: 'OPEN', allocationRevision: 1 }));
    SettlementBatch.findOne.mockReturnValue(chain({ _id: 'batch-1', status: 'OPEN', allocationRevision: 1 }));
    generateReceiptNum.mockResolvedValue('FEED-RCPT-1');
    transactionService.generateServerSeqNum.mockResolvedValue('SEQ-1');
    Inventory.findOneAndUpdate.mockResolvedValue({ _id: PRODUCT_A, stock: 8 });
    Ledger.findOne.mockReturnValue(chain({ runningBalance: 10000 }, { lean: true }));
    Ledger.create.mockImplementation(async (docs) =>
      (Array.isArray(docs) ? docs : [docs]).map((doc, index) => ({
        _id: `ledger-${index}`,
        ...doc,
      }))
    );
    updateFarmerBalance.mockResolvedValue({ _id: FARMER_ID });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('requires a bounded, trimmed clientIdempotencyKey before querying', async () => {
    for (const key of [undefined, '', '   ', 'x'.repeat(201)]) {
      await expect(
        feedPurchaseService.purchaseFeed(
          {
            farmerId: FARMER_ID,
            products: [{ productId: PRODUCT_A, quantity: 1, category: 'Feed' }],
            adminId: 'admin-1',
            cooperativeId: COOP_ID,
            collectedBy: 'Receiver',
            clientIdempotencyKey: key,
          },
          {}
        )
      ).rejects.toThrow(/clientIdempotencyKey/i);
    }

    expect(Transaction.findOne).not.toHaveBeenCalled();
    expect(Transaction.create).not.toHaveBeenCalled();
  });

  it('uses deterministic per-line keys and snapshots period, receipt and transaction reference', async () => {
    Inventory.findOne
      .mockReturnValueOnce(chain(product(PRODUCT_A, 'Dairy Meal', 1200)))
      .mockReturnValueOnce(chain(product(PRODUCT_B, 'Calf Pellets', 500)));
    Transaction.create
      .mockImplementationOnce(async ([doc]) => [{ _id: 'tx-1', ...doc }])
      .mockImplementationOnce(async ([doc]) => [{ _id: 'tx-2', ...doc }]);

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: FARMER_ID,
        products: [
          { productId: PRODUCT_A, quantity: 2, category: 'Feed' },
          { productId: PRODUCT_B, quantity: 1, category: 'Feed' },
        ],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        collectedBy: '  Receiver One  ',
        paymentMethod: 'balance',
        clientIdempotencyKey: '  feed-key-1  ',
      },
      {}
    );

    expect(Transaction.findOne).toHaveBeenCalledWith(expect.objectContaining({
      cooperativeId: COOP_ID,
      idempotency_key: 'feed-key-1',
      type: 'feed',
    }));

    const createdDocs = Transaction.create.mock.calls.map(([docs]) => docs[0]);
    expect(createdDocs).toHaveLength(2);
    expect(createdDocs[0].idempotency_key).toBe('feed-key-1');
    expect(createdDocs[1].idempotency_key).toBe(`feed-key-1:1:${PRODUCT_B}`);
    expect(createdDocs.every((doc) => doc.device_id === `FEED-${result.purchaseId}`)).toBe(true);
    expect(createdDocs.every((doc) => doc.timestamp_server.getTime() === Date.parse('2026-12-22T21:30:00.000Z'))).toBe(true);
    expect(result.feedPeriod).toEqual({
      closingDay: 25,
      businessDate: '2026-12-23',
      periodKey: '2026-12-25',
      periodStart: '2026-11-26',
      periodEnd: '2026-12-25',
      periodEndExclusive: '2026-12-26',
    });
    expect(createdDocs.map((doc) => doc.feedPeriod)).toEqual([result.feedPeriod, result.feedPeriod]);

    const snapshotSet = Transaction.updateMany.mock.calls[0][1].$set;
    expect(snapshotSet.receiptSnapshot).toMatchObject({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FEED-RCPT-1',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      total: 2900,
      walletBalance: 10000,
      paymentMethod: 'balance',
      collectedBy: 'Receiver One',
      transactionReference: result.purchaseId,
      feedAccountingModel: 'DEFERRED_DEBT',
      walletUnchanged: true,
      outstandingFeedDebt: 2900,
    });
    expect(snapshotSet.receiptSnapshot.items).toEqual([
      {
        productName: 'Dairy Meal',
        quantity: 2,
        unit: 'bag',
        category: 'Feed',
        unitPrice: 1200,
        lineTotal: 2400,
      },
      {
        productName: 'Calf Pellets',
        quantity: 1,
        unit: 'bag',
        category: 'Feed',
        unitPrice: 500,
        lineTotal: 500,
      },
    ]);

    expect(Ledger.create).not.toHaveBeenCalled();
    expect(updateFarmerBalance).not.toHaveBeenCalled();
    expect(FeedRecoveryAllocation.create).toHaveBeenCalledTimes(2);
    expect(result.feedAccountingModel).toBe('DEFERRED_DEBT');
    expect(result.balanceBefore).toBe(10000);
    expect(result.balanceAfter).toBe(10000);
    expect(result.walletUnchanged).toBe(true);
    expect(result.outstandingFeedDebt).toBe(2900);
    expect(result.paymentSummary).toMatchObject({
      balanceAdjusted: false,
      walletUnchanged: true,
      outstandingFeedDebt: 2900,
    });
    expect(result.feedDebt).toMatchObject({
      accountingModel: 'DEFERRED_DEBT',
      allocatedAmount: 2900,
      outstandingAmount: 2900,
      recoveredAmount: 0,
    });

    expect(result.reprint).toBe(false);
    expect(result.transactionReference).toBe(result.purchaseId);
    expect(result.receipt.isReprint).toBe(false);
    expect(result.receipt.printable).toContain('COPY: ORIGINAL');
    expect(result.receipt.printable).toContain('RECEIPT: FEED-RCPT-1');
    expect(result.receipt.printable).toContain(`TXN: ${result.purchaseId}`);
    expect(result.receipt.printable).toContain('Dairy Meal 2 bag @1,200=2,400');
    expect(result.receipt.printable).toContain('WALLET UNCHANGED KES 10,000');
    expect(result.receipt.printable).toContain('FEED DEBT KES 2,900');
    expect(result.receipt.printable).toBeDefined();
    expect(result.receipt.printable).toContain('RECOVERY: December 2026');
    expect(result.receipt.sms).toContain('Wallet unchanged KES 10,000');
    expect(result.receipt.sms).toContain('Feed debt KES 2,900');
    expect(result.receipt.sms).toContain('Recover in December 2026 settlement');
    expect(result.receipt.printable).not.toContain('PAID: BALANCE');

    expect(smsService.sendSMS).not.toHaveBeenCalled();
    await feedPurchaseService.queuePurchaseSms(result);
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
    expect(smsService.sendSMS).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: 'feed_purchase:tx-1',
      type: 'feed_purchase',
    }));
  });

  it('replays a stored receipt snapshot as a reprint without repeating side effects or SMS', async () => {
    const storedSnapshot = {
      cooperativeName: 'Original Cooperative',
      receiptNumber: 'ORIGINAL-RCPT-1',
      farmerName: 'Original Farmer Name',
      farmerCode: 'OLD-CODE',
      items: [{
        productName: 'Original Feed',
        quantity: 2,
        unit: 'bag',
        category: 'Feed',
        unitPrice: 1000,
        lineTotal: 2000,
      }],
      total: 2000,
      walletBalance: 8000,
      paymentMethod: 'balance',
      collectedBy: 'Original Collector',
      issuedAt: '2026-12-01T06:00:00.000Z',
      transactionReference: 'original-purchase-ref',
    };
    const existing = {
      _id: 'tx-existing',
      receipt_num: 'ORIGINAL-RCPT-1',
      purchaseId: 'original-purchase-ref',
      paymentMethod: 'balance',
      collectedBy: 'Original Collector',
      feedPeriod: {
        closingDay: 22,
        businessDate: '2026-12-01',
        periodKey: '2026-12-22',
        periodStart: '2026-11-23',
        periodEnd: '2026-12-22',
        periodEndExclusive: '2026-12-23',
      },
      receiptSnapshot: storedSnapshot,
      timestamp_server: new Date('2026-12-01T06:00:00.000Z'),
    };

    Transaction.findOne.mockReturnValue(chain(existing));
    Transaction.find.mockReturnValue(chain([existing], { lean: true }));
    Inventory.find.mockReturnValue(chain([product(PRODUCT_A, 'Changed Feed', 9999, 1)], { lean: true }));
    Cooperative.findById.mockReturnValue(chain({
      _id: COOP_ID,
      name: 'Renamed Cooperative',
      feedClosingDay: 5,
    }));
    Farmer.findOne.mockReturnValue(chain({
      ...farmer,
      name: 'Renamed Farmer',
      farmer_code: 'NEW-CODE',
    }, { lean: true }));

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: FARMER_ID,
        products: [{ productId: PRODUCT_A, quantity: 99, category: 'Feed' }],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        collectedBy: 'Different Collector',
        paymentMethod: 'cash',
        clientIdempotencyKey: 'feed-key-existing',
      },
      {}
    );

    expect(result).toMatchObject({
      success: true,
      duplicate: true,
      reprint: true,
      receiptNumber: 'ORIGINAL-RCPT-1',
      transactionReference: 'original-purchase-ref',
      feedPeriod: existing.feedPeriod,
    });
    expect(result.receipt.isReprint).toBe(true);
    expect(result.receipt.printable).toContain('COPY: REPRINT');
    expect(result.receipt.printable).toContain('RECEIPT: ORIGINAL-RCPT-1');
    expect(result.receipt.printable).toContain('TXN: original-purchase-ref');
    expect(result.receipt.printable).toContain('ORIGINAL');
    expect(result.receipt.printable).toContain('Original Feed 2 bag @1,000=2,000');
    expect(result.receipt.printable).toContain('Original Farmer Name #OLD-CODE');
    expect(result.receipt.printable).toContain('WALLET KES 8,000');
    expect(result.receipt.printable).toContain('PAID: BALANCE');
    expect(result.receipt.printable).not.toContain('RENAMED');
    expect(result.receipt.printable).not.toContain('9,999');
    expect(result.receipt.printable).not.toContain('COPY: ORIGINAL');

    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Inventory.findOneAndUpdate).not.toHaveBeenCalled();
    expect(Ledger.create).not.toHaveBeenCalled();
    expect(updateFarmerBalance).not.toHaveBeenCalled();
    expect(Transaction.updateMany).not.toHaveBeenCalled();

    await feedPurchaseService.queuePurchaseSms(result);
    expect(smsService.sendSMS).not.toHaveBeenCalled();
  });

  it('records cash feed sales without changing wallet balance in the persisted snapshot', async () => {
    Inventory.findOne.mockReturnValue(chain(product(PRODUCT_A, 'Dairy Meal', 1200)));
    Transaction.create.mockImplementation(async ([doc]) => [{ _id: 'tx-cash', ...doc }]);

    const result = await feedPurchaseService.purchaseFeed(
      {
        farmerId: FARMER_ID,
        products: [{ productId: PRODUCT_A, quantity: 2, category: 'Feed' }],
        adminId: 'admin-1',
        cooperativeId: COOP_ID,
        collectedBy: 'Cash Receiver',
        paymentMethod: 'cash',
        clientIdempotencyKey: 'feed-cash-1',
      },
      {}
    );

    expect(Ledger.create).not.toHaveBeenCalled();
    expect(updateFarmerBalance).not.toHaveBeenCalled();
    expect(Transaction.updateMany.mock.calls[0][1].$set.receiptSnapshot).toMatchObject({
      paymentMethod: 'cash',
      walletBalance: 10000,
      total: 2400,
      transactionReference: result.purchaseId,
    });
    expect(result.receipt.printable).toContain('PAID: CASH');
    expect(result.receipt.printable).not.toContain('WALLET KES');
  });
});
