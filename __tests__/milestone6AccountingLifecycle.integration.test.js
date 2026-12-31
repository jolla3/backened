const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const Cooperative = require('../models/cooperative');
const Farmer = require('../models/farmer');
const Inventory = require('../models/inventory');
const Transaction = require('../models/transaction');
const Ledger = require('../models/ledger');
const RateVersion = require('../models/rateVersion');
const SettlementBatch = require('../models/SettlementBatch');
const Settlement = require('../models/settlement');
const Payment = require('../models/payment');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const FeedReturn = require('../models/feedReturn');
const LiabilityAdjustment = require('../models/liabilityAdjustment');

const { postWalletMovements, runWalletTransaction } = require('../utils/walletLedger');
const { getWalletBalance } = require('../utils/walletLedger');
const feedPurchaseService = require('../services/feedPurchaseService');
const feedReturnService = require('../services/feedReturnService');
const syncService = require('../services/syncService');
const settlementService = require('../services/settlementService');
const liabilityAdjustmentService = require('../services/liabilityAdjustmentService');
const accountingReportService = require('../services/reports/accountingReportService');
const { reconcileSnapshot } = require('../services/migrationReconciliationService');

jest.setTimeout(240000);

let replSet;

const TX_OPTS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

const actor = () => new mongoose.Types.ObjectId();
const oid = () => new mongoose.Types.ObjectId();

const createBase = async (overrides = {}) => {
  const userId = actor();
  const coop = await Cooperative.create({
    name: `Test Dairy ${Math.random().toString(36).slice(2, 8)}`,
    registrationNumber: `REG-${Math.random().toString(36).slice(2, 10)}`,
    allowNegativeBalances: true,
    feedClosingDay: 22,
    smsEnabled: false,
    ...overrides.coop,
  });
  const farmer = await Farmer.create({
    name: 'Lifecycle Farmer',
    farmer_code: `F${Math.random().toString(36).slice(2, 7)}`,
    cooperativeId: coop._id,
    isActive: true,
    currentBalance: 0,
  });
  const product = await Inventory.create({
    name: 'Dairy Meal',
    category: 'Feed',
    stock: 1000,
    price: 200,
    threshold: 5,
    unit: 'bag',
    cooperativeId: coop._id,
    created_by: userId,
  });
  await RateVersion.create({
    type: 'feed',
    rate: 1,
    effective_date: new Date('2020-01-01T00:00:00.000Z'),
    admin_id: userId,
    cooperativeId: coop._id,
  });
  return { coop, farmer, product, userId };
};

const postMilk = async ({ coop, farmer, userId, date, amount, litres = 100 }) => {
  return runWalletTransaction(async (session) => postWalletMovements({
    cooperativeId: coop._id,
    farmerId: farmer._id,
    session,
    allowNegativeBalance: true,
    movements: [{
      type: 'MILK_CREDIT',
      amount,
      description: `Milk ${date}`,
      reference: `MILK-${date}-${Math.random().toString(36).slice(2, 7)}`,
      createdBy: userId,
      timestamp: new Date(`${date}T09:00:00+03:00`),
      businessDate: date,
      metadata: { litres, businessDate: date },
    }],
  }), { maxAttempts: 5, txOptions: TX_OPTS });
};

const syncFeed = async ({
  coop,
  farmer,
  product,
  userId,
  date,
  quantity,
  paymentMethod = 'balance',
  closingDay = 22,
  key = `sync-feed-${Math.random().toString(36).slice(2, 10)}`,
}) => {
  const delta = {
    type: 'feed',
    idempotency_key: key,
    farmer_id: farmer._id,
    product_id: product._id,
    quantity,
    category: product.category,
    collectedBy: 'Sync Agent',
    timestamp_local: `${date}T09:00:00+03:00`,
    collectionDate: date,
    collectionShift: 'AM',
    paymentMethod,
    feedClosingDay: closingDay,
  };
  return runWalletTransaction(
    (session) => syncService.reconcileDeltas([delta], coop._id, session, { actorId: userId }),
    { maxAttempts: 5, txOptions: TX_OPTS }
  );
};

// Historical legacy sale fixture (pre-deferred-debt, immediate wallet debit).
// Used only to keep legacy feed-return/audit compatibility covered.
const createLegacyBalanceFeed = async ({
  coop,
  farmer,
  product,
  userId,
  date = '2025-12-10',
  quantity = 10,
  unitPrice = 200,
}) => {
  const cost = quantity * unitPrice;
  const [line] = await Transaction.create([{
    cooperativeId: coop._id,
    farmer_id: farmer._id,
    product_id: product._id,
    productName: product.name,
    type: 'feed',
    status: 'completed',
    quantity,
    unit: product.unit,
    unitPrice,
    cost,
    paymentMethod: 'balance',
    // Legacy rows have no deferred-debt marker and were debited immediately.
    receipt_num: `LEGACY-FEED-${Math.random().toString(36).slice(2, 8)}`,
    purchaseId: new mongoose.Types.ObjectId(),
    clientIdempotencyKey: `legacy-${Math.random().toString(36).slice(2, 10)}`,
    createdBy: userId,
    timestamp_local: new Date(`${date}T09:00:00+03:00`),
    timestamp_server: new Date(`${date}T09:00:00+03:00`),
    collectionDate: date,
    collectionShift: 'AM',
    feedPeriod: {
      closingDay: 22,
      businessDate: date,
      periodStart: '2025-11-23',
      periodEnd: '2025-12-22',
      periodEndExclusive: '2025-12-23',
      periodKey: '2025-12-22',
    },
  }]);
  await runWalletTransaction(
    (session) => postWalletMovements({
      cooperativeId: coop._id,
      farmerId: farmer._id,
      session,
      allowNegativeBalance: true,
      movements: [{
        transactionId: line._id,
        type: 'FEED_DEBIT',
        amount: -cost,
        description: `Legacy feed ${line.receipt_num}`,
        reference: line.receipt_num,
        createdBy: userId,
        timestamp: new Date(`${date}T09:00:00+03:00`),
        businessDate: date,
        idempotencyKey: `LEGACY_FEED_DEBIT:${line._id}`,
        metadata: { legacy: true },
      }],
    }),
    { maxAttempts: 5, txOptions: TX_OPTS }
  );
  await FeedRecoveryAllocation.create({
    cooperativeId: coop._id,
    farmerId: farmer._id,
    transactionId: line._id,
    originalLineId: String(line._id),
    kind: 'ORIGINAL',
    sourceKey: `FEED_CHARGE:${line._id}`,
    idempotencyKey: `FEED_ALLOCATION:${coop._id}:${line._id}`,
    originalFeedPeriodKey: '2025-12-22',
    originalFeedPeriod: line.feedPeriod,
    intendedYear: 2025,
    intendedMonth: 12,
    year: 2025,
    month: 12,
    amount: cost,
    delta: cost,
    status: 'PLANNED',
    reason: 'Legacy fixture original allocation',
  });
  return typeof line.toObject === 'function' ? line.toObject() : line;
};

const onlinePurchase = async ({ coop, farmer, product, userId, quantity = 1, paymentMethod = 'balance', key }) => {
  return runWalletTransaction(
    (session) => feedPurchaseService.purchaseFeed({
      farmerId: farmer._id,
      products: [{ productId: product._id, quantity, category: product.category }],
      adminId: userId,
      cooperativeId: coop._id,
      paymentMethod,
      collectedBy: 'Agent',
      clientIdempotencyKey: key || `online-${Math.random().toString(36).slice(2, 10)}`,
    }, session),
    { maxAttempts: 5, txOptions: TX_OPTS }
  );
};

const generateApproveSettle = async ({ coop, userId, year, month }) => {
  const generated = await settlementService.generateSettlements(coop._id, year, month, userId);
  const batchId = generated.batch._id;
  await settlementService.approveBatch(batchId, userId, coop._id);
  await settlementService.settleBatch(batchId, userId, coop._id);
  return SettlementBatch.findById(batchId).lean();
};

const settlementFor = async ({ coop, farmer, year, month }) => {
  const s = await Settlement.findOne({
    cooperativeId: coop._id,
    farmerId: farmer._id,
    year,
    month,
  }).lean();
  return s;
};

const walletBalance = async (coop, farmer) => {
  const r = await getWalletBalance({ cooperativeId: coop._id, farmerId: farmer._id });
  return r.balance;
};

const payAndConfirm = async ({ settlement, userId, coop, amount, method = 'CASH', key, confirm = true }) => {
  const recorded = await settlementService.recordPayment(
    settlement._id,
    { amount, method, reference: `PAY-${amount}`, notes: 'test' },
    userId,
    coop._id,
    null,
    key || `pay-${Math.random().toString(36).slice(2, 10)}`
  );
  if (!confirm) return recorded;
  return settlementService.confirmPayment(recorded.payment._id, userId, 'EXTREF', coop._id);
};

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replSet.getUri('milestone6_accounting_lifecycle'));
  await Promise.all([
    Cooperative.init(),
    Farmer.init(),
    Inventory.init(),
    Transaction.init(),
    Ledger.init(),
    SettlementBatch.init(),
    Settlement.init(),
    Payment.init(),
    FeedRecoveryAllocation.init(),
    FeedReturn.init(),
    LiabilityAdjustment.init(),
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
    Inventory.deleteMany({}),
    Transaction.deleteMany({}),
    Ledger.deleteMany({}),
    RateVersion.deleteMany({}),
    SettlementBatch.deleteMany({}),
    Settlement.deleteMany({}),
    Payment.deleteMany({}),
    FeedRecoveryAllocation.deleteMany({}),
    FeedReturn.deleteMany({}),
    LiabilityAdjustment.deleteMany({}),
  ]);
});

describe('Milestone 6 feed accounting lifecycle integration', () => {
  it('Scenario A: balance feed reduces entitlement once, transfer opens liability, confirmed payment clears it', async () => {
    const { coop, farmer, product, userId } = await createBase();
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 3000 });
    await syncFeed({ coop, farmer, product, userId, date: '2025-11-25', quantity: 10 });
    // Deferred debt: wallet stays at the milk credit; no immediate feed debit.
    expect(await walletBalance(coop, farmer)).toBe(3000);
    expect(await Ledger.countDocuments({ cooperativeId: coop._id, type: 'FEED_DEBIT' })).toBe(0);

    await generateApproveSettle({ coop, userId, year: 2025, month: 12 });
    const settlement = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    expect(settlement.feedRecovery).toBe(2000);
    expect(settlement.milkEarnings).toBe(3000);
    expect(settlement.settlementEntitlement).toBe(1000);
    expect(settlement.settlementAmount).toBe(1000);
    expect(settlement.debtCarry).toBe(0);
    // The single SETTLEMENT transfer moves both the net payout (1000) and the
    // deferred feed recovery (2000), leaving wallet 0. Feed debt stays in the
    // allocation subledger; no synthetic FEED_DEBIT wallet row is created.
    expect(settlement.deferredFeedRecovery).toBe(2000);
    const decTransfer = await Ledger.findOne({
      cooperativeId: coop._id, settlementId: settlement._id, type: 'SETTLEMENT',
    }).lean();
    expect(decTransfer.amount).toBe(-3000);
    expect(await walletBalance(coop, farmer)).toBe(0);

    const confirmed = await payAndConfirm({ settlement, userId, coop, amount: 1000 });
    expect(confirmed.settlement.amountPaid).toBe(1000);
    expect(confirmed.settlement.paymentStatus).toBe('PAID');
    expect(await walletBalance(coop, farmer)).toBe(0);
  });

  it('Scenario B/C/F/J: period split, cash no-recovery, negative carry and three-period conservation', async () => {
    const { coop, farmer, product, userId } = await createBase();
    // Dec milk 5000, Jan milk 4000. Feed Dec21 (Dec) and Dec24 (Jan).
    // Post feed first, then Dec milk; Dec transfer is uncapped and leaves the
    // wallet negative until Jan milk/transfer recover it.
    await syncFeed({ coop, farmer, product, userId, date: '2025-12-21', quantity: 10 }); // 2000 Dec
    await syncFeed({ coop, farmer, product, userId, date: '2025-12-24', quantity: 10 }); // 2000 Jan
    await syncFeed({ coop, farmer, product, userId, date: '2025-12-10', quantity: 2, paymentMethod: 'cash' }); // cash 400 (no allocation)
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 5000 });

    await generateApproveSettle({ coop, userId, year: 2025, month: 12 });
    const dec = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    expect(dec.feedRecovery).toBe(2000);
    expect(dec.settlementAmount).toBe(3000);
    expect(dec.debtCarry).toBe(0);
    // Milk 5000 credited; settlement transfer clears payout 3000 + deferred feed 2000.
    expect(dec.deferredFeedRecovery).toBe(2000);
    expect(await walletBalance(coop, farmer)).toBe(0);

    await postMilk({ coop, farmer, userId, date: '2026-01-05', amount: 4000 });
    await generateApproveSettle({ coop, userId, year: 2026, month: 1 });
    const jan = await settlementFor({ coop, farmer, year: 2026, month: 1 });
    expect(jan.feedRecovery).toBe(2000);
    expect(jan.settlementAmount).toBe(2000);
    expect(jan.deferredFeedRecovery).toBe(2000);
    expect(await walletBalance(coop, farmer)).toBe(0);

    const cash = await Transaction.findOne({ cooperativeId: coop._id, paymentMethod: 'cash' }).lean();
    expect(cash).toBeTruthy();
    expect(await FeedRecoveryAllocation.countDocuments({ transactionId: cash._id })).toBe(0);
    expect(await Ledger.countDocuments({ transactionId: cash._id })).toBe(0);

    const report = await accountingReportService.fetchFeedRecoveryReport({
      cooperativeId: coop._id,
      feedPeriodYear: 2025,
      feedPeriodMonth: 12,
    });
    expect(report.summary.feedPeriodRevenue).toBe(2400);
    expect(report.summary.netFeedRevenue).toBe(2400);

    // Scenario F: negative wallet, entitlement negative, no transfer/liability.
    const envF = await createBase();
    await postMilk({ coop: envF.coop, farmer: envF.farmer, userId: envF.userId, date: '2025-12-05', amount: 1000 });
    await syncFeed({ coop: envF.coop, farmer: envF.farmer, product: envF.product, userId: envF.userId, date: '2025-12-10', quantity: 10 });
    await generateApproveSettle({ coop: envF.coop, userId: envF.userId, year: 2025, month: 12 });
    const f = await settlementFor({ coop: envF.coop, farmer: envF.farmer, year: 2025, month: 12 });
    expect(f.settlementEntitlement).toBe(-1000);
    expect(f.settlementAmount).toBe(0);
    expect(f.debtCarry).toBe(1000);
    expect(await Payment.countDocuments({ cooperativeId: envF.coop._id })).toBe(0);
    // Deferred feed did not debit the wallet at purchase; settlement lock
    // applies the 2000 recovery transfer, leaving the -1000 deficit/debt carry.
    expect(f.deferredFeedRecovery).toBe(2000);
    expect(await walletBalance(envF.coop, envF.farmer)).toBe(-1000);

    // Scenario J: Dec milk 2000, Dec10 feed 1000 (Dec), Dec24 feed 5000 (Jan),
    // Jan milk 1000, Feb milk 5000. Debt carry is 4000 in Jan, 0 in Feb.
    const envJ = await createBase();
    await postMilk({ coop: envJ.coop, farmer: envJ.farmer, userId: envJ.userId, date: '2025-12-05', amount: 2000 });
    await syncFeed({ coop: envJ.coop, farmer: envJ.farmer, product: envJ.product, userId: envJ.userId, date: '2025-12-10', quantity: 5 }); // 1000
    await syncFeed({ coop: envJ.coop, farmer: envJ.farmer, product: envJ.product, userId: envJ.userId, date: '2025-12-24', quantity: 25 }); // 5000
    await generateApproveSettle({ coop: envJ.coop, userId: envJ.userId, year: 2025, month: 12 });
    const jDec = await settlementFor({ coop: envJ.coop, farmer: envJ.farmer, year: 2025, month: 12 });
    expect(jDec.feedRecovery).toBe(1000);
    expect(jDec.settlementAmount).toBe(1000);
    expect(jDec.deferredFeedRecovery).toBe(1000);
    await payAndConfirm({ settlement: jDec, userId: envJ.userId, coop: envJ.coop, amount: 1000 });
    // Dec milk 2000 is fully cleared by payout 1000 + deferred feed recovery 1000.
    expect(await walletBalance(envJ.coop, envJ.farmer)).toBe(0);

    await postMilk({ coop: envJ.coop, farmer: envJ.farmer, userId: envJ.userId, date: '2026-01-05', amount: 1000 });
    await generateApproveSettle({ coop: envJ.coop, userId: envJ.userId, year: 2026, month: 1 });
    const jJan = await settlementFor({ coop: envJ.coop, farmer: envJ.farmer, year: 2026, month: 1 });
    expect(jJan.openingDebtCarry).toBe(0);
    expect(jJan.feedRecovery).toBe(5000);
    expect(jJan.settlementEntitlement).toBe(-4000);
    expect(jJan.settlementAmount).toBe(0);
    expect(jJan.debtCarry).toBe(4000);
    expect(jJan.deferredFeedRecovery).toBe(5000);
    // Jan milk 1000 - 5000 deferred feed recovery = -4000 wallet/debt carry.
    expect(await walletBalance(envJ.coop, envJ.farmer)).toBe(-4000);

    await postMilk({ coop: envJ.coop, farmer: envJ.farmer, userId: envJ.userId, date: '2026-02-05', amount: 5000 });
    await generateApproveSettle({ coop: envJ.coop, userId: envJ.userId, year: 2026, month: 2 });
    const jFeb = await settlementFor({ coop: envJ.coop, farmer: envJ.farmer, year: 2026, month: 2 });
    expect(jFeb.openingDebtCarry).toBe(-4000);
    expect(jFeb.settlementEntitlement).toBe(1000);
    expect(jFeb.settlementAmount).toBe(1000);
    expect(jFeb.debtCarry).toBe(0);
    expect(jFeb.deferredFeedRecovery).toBe(0);
    expect(await walletBalance(envJ.coop, envJ.farmer)).toBe(0);
  });

  it('Scenario D/H and policy history: offline feed keeps original business period and late charges redirect once', async () => {
    const { coop, farmer, product, userId } = await createBase();
    const res = await syncFeed({ coop, farmer, product, userId, date: '2025-12-21', quantity: 10 }); // 2000
    expect(res.conflicts).toHaveLength(0);
    const tx = await Transaction.findById(res.results[0].data._id).lean();
    expect(tx.feedPeriod.periodKey).toBe('2025-12-22');
    expect(tx.feedPeriod.businessDate).toBe('2025-12-21');
    expect(tx.collectionDate).toBe('2025-12-21');
    expect(await walletBalance(coop, farmer)).toBe(0);
    const alloc = await FeedRecoveryAllocation.findOne({ transactionId: tx._id }).lean();
    expect(alloc.kind).toBe('ORIGINAL');
    expect(alloc.year).toBe(2025);
    expect(alloc.month).toBe(12);
    expect(alloc.intendedYear).toBe(2025);
    expect(alloc.intendedMonth).toBe(12);
    expect(await FeedRecoveryAllocation.countDocuments({ transactionId: tx._id })).toBe(1);

    // Offline delta without captured closing day resolves the effective history.
    await Cooperative.findByIdAndUpdate(coop._id, {
      $push: {
        feedClosingDayHistory: {
          closingDay: 22,
          effectiveFrom: '2020-01-01',
          note: 'baseline',
        },
      },
    });
    const noCaptured = await syncFeed({
      coop,
      farmer,
      product,
      userId,
      date: '2025-12-15',
      quantity: 1,
      closingDay: undefined,
    });
    expect(noCaptured.conflicts).toHaveLength(0);
    const tx2 = await Transaction.findById(noCaptured.results[0].data._id).lean();
    expect(tx2.feedPeriod.closingDay).toBe(22);
    expect(tx2.feedPeriod.periodKey).toBe('2025-12-22');

    const mismatch = await syncFeed({
      coop: { ...coop.toObject(), _id: coop._id },
      farmer,
      product,
      userId,
      date: '2025-12-15',
      quantity: 1,
      closingDay: 25,
    });
    expect(mismatch.conflicts[0].reason).toBe('feed_policy_mismatch');

    // Late offline scenario H after Dec is locked/closed.
    const envH = await createBase();
    await postMilk({ coop: envH.coop, farmer: envH.farmer, userId: envH.userId, date: '2025-12-05', amount: 3000 });
    await generateApproveSettle({ coop: envH.coop, userId: envH.userId, year: 2025, month: 12 });
    const decBatch = await SettlementBatch.findOne({
      cooperativeId: envH.coop._id, year: 2025, month: 12,
    });
    await settlementService.closeBatch(decBatch._id, envH.userId, envH.coop._id);
    const decSettlement = await settlementFor({ coop: envH.coop, farmer: envH.farmer, year: 2025, month: 12 });
    expect(decSettlement.settlementAmount).toBe(3000);
    await payAndConfirm({ settlement: decSettlement, userId: envH.userId, coop: envH.coop, amount: 3000 });
    const decPaidSnapshot = await Settlement.findById(decSettlement._id).lean();

    const late = await syncFeed({ coop: envH.coop, farmer: envH.farmer, product: envH.product, userId: envH.userId, date: '2025-12-21', quantity: 25 }); // 5000
    expect(late.conflicts).toHaveLength(0);
    const lateTx = await Transaction.findById(late.results[0].data._id).lean();
    expect(lateTx.feedPeriod.periodKey).toBe('2025-12-22'); // frozen original period
    expect(await walletBalance(envH.coop, envH.farmer)).toBe(0); // deferred feed does not debit wallet
    const lateAlloc = await FeedRecoveryAllocation.findOne({ transactionId: lateTx._id }).lean();
    expect(lateAlloc.kind).toBe('LATE_RECOVERY');
    expect(lateAlloc.originalFeedPeriodKey).toBe('2025-12-22');
    expect(lateAlloc.intendedYear).toBe(2025);
    expect(lateAlloc.intendedMonth).toBe(12);
    expect(lateAlloc.year).toBe(2026);
    expect(lateAlloc.month).toBe(1);

    await postMilk({ coop: envH.coop, farmer: envH.farmer, userId: envH.userId, date: '2026-01-05', amount: 3000 });
    await generateApproveSettle({ coop: envH.coop, userId: envH.userId, year: 2026, month: 1 });
    const hJan = await settlementFor({ coop: envH.coop, farmer: envH.farmer, year: 2026, month: 1 });
    expect(hJan.feedRecovery).toBe(5000);
    expect(hJan.settlementEntitlement).toBe(-2000);
    expect(hJan.settlementAmount).toBe(0);
    expect(hJan.debtCarry).toBe(2000);
    expect(hJan.deferredFeedRecovery).toBe(5000);
    expect(await walletBalance(envH.coop, envH.farmer)).toBe(-2000);

    await postMilk({ coop: envH.coop, farmer: envH.farmer, userId: envH.userId, date: '2026-02-05', amount: 2500 });
    await generateApproveSettle({ coop: envH.coop, userId: envH.userId, year: 2026, month: 2 });
    const hFeb = await settlementFor({ coop: envH.coop, farmer: envH.farmer, year: 2026, month: 2 });
    expect(hFeb.settlementEntitlement).toBe(500);
    expect(hFeb.settlementAmount).toBe(500);
    expect(await walletBalance(envH.coop, envH.farmer)).toBe(0);
    await payAndConfirm({ settlement: hFeb, userId: envH.userId, coop: envH.coop, amount: 500 });
    expect(await walletBalance(envH.coop, envH.farmer)).toBe(0);

    const decAfter = await Settlement.findById(decPaidSnapshot._id).lean();
    expect(decAfter.settlementAmount).toBe(decPaidSnapshot.settlementAmount);
    expect(decAfter.amountPaid).toBe(decPaidSnapshot.amountPaid);
    expect(String(decAfter.updatedAt)).toBe(String(decPaidSnapshot.updatedAt));
  });

  it('M2 partial returns: cumulative caps, cash vs wallet refunds, closed-period credit allocation, concurrency', async () => {
    const { coop, farmer, product, userId } = await createBase();
    const online = await onlinePurchase({ coop, farmer, product, userId, quantity: 10 });
    const line = await Transaction.findById(online.transactions[0]._id).lean();
    expect(line.cost).toBe(2000);
    expect(line.feedAccountingModel).toBe('DEFERRED_DEBT');
    expect(await walletBalance(coop, farmer)).toBe(0);
    expect(await FeedRecoveryAllocation.countDocuments({ transactionId: line._id })).toBe(1);
    expect(await Ledger.countDocuments({ cooperativeId: coop._id, type: 'FEED_DEBIT' })).toBe(0);

    // Deferred-debt originals never used the legacy wallet-credit return flow.
    await expect(feedReturnService.createFeedReturn({
      originalTransactionId: line._id,
      quantity: 4,
      restockQuantity: 2,
      writeOffQuantity: 2,
      amount: 800,
      reason: 'Deferred return should be rejected',
      createdBy: userId,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED' });
    expect(await FeedReturn.countDocuments({ originalTransactionId: line._id })).toBe(0);

    // Legacy historical balance sale retains the audit-compatible partial
    // return workflow (wallet debit existed at original posting).
    const legacyLine = await createLegacyBalanceFeed({ coop, farmer, product, userId, quantity: 10 });
    expect(await walletBalance(coop, farmer)).toBe(-2000);

    const ret = await feedReturnService.createFeedReturn({
      originalTransactionId: legacyLine._id,
      quantity: 4,
      restockQuantity: 2,
      writeOffQuantity: 2,
      amount: 800,
      reason: 'Damaged bags',
      createdBy: userId,
      cooperativeId: coop._id,
      idempotencyKey: 'return-1',
    });
    expect(ret.feedReturn.quantity).toBe(4);
    expect(ret.feedReturn.walletCreditAmount).toBe(800);
    expect(ret.allocation.kind).toBe('REVERSAL_CREDIT');
    expect(ret.allocation.delta).toBe(-800);
    expect(await walletBalance(coop, farmer)).toBe(-1200);
    expect((await Inventory.findById(product._id).lean()).stock).toBe(992); // 1000-10+2

    const replay = await feedReturnService.createFeedReturn({
      originalTransactionId: legacyLine._id,
      quantity: 4,
      restockQuantity: 2,
      writeOffQuantity: 2,
      amount: 800,
      reason: 'Damaged bags',
      createdBy: userId,
      cooperativeId: coop._id,
      idempotencyKey: 'return-1',
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(await FeedReturn.countDocuments({ originalTransactionId: legacyLine._id })).toBe(1);
    expect(await Ledger.countDocuments({ type: 'FEED_REVERSAL_CREDIT', cooperativeId: coop._id })).toBe(1);

    await expect(feedReturnService.createFeedReturn({
      originalTransactionId: legacyLine._id,
      quantity: 7,
      restockQuantity: 7,
      amount: 100,
      reason: 'over quantity',
      createdBy: userId,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'FEED_RETURN_CAP_EXCEEDED' });

    await expect(feedReturnService.createFeedReturn({
      originalTransactionId: legacyLine._id,
      quantity: 2,
      restockQuantity: 2,
      amount: 1300, // remaining value 1200
      reason: 'over value',
      createdBy: userId,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'FEED_RETURN_CAP_EXCEEDED' });

    // Cash line: no wallet ledger row and no recovery allocation; refund capped.
    const cash = await syncFeed({
      coop, farmer, product, userId, date: '2025-12-10', quantity: 5, paymentMethod: 'cash',
    });
    const cashLine = await Transaction.findById(cash.results[0].data._id).lean();
    expect(cashLine.cost).toBe(1000);
    const ledgerCountBefore = await Ledger.countDocuments({ cooperativeId: coop._id });
    const allocCountBefore = await FeedRecoveryAllocation.countDocuments({ cooperativeId: coop._id });
    const cashReturn = await feedReturnService.createFeedReturn({
      originalTransactionId: cashLine._id,
      quantity: 2,
      restockQuantity: 2,
      amount: 400,
      reason: 'Cash refund',
      createdBy: userId,
      cooperativeId: coop._id,
    });
    expect(cashReturn.feedReturn.refundMethod).toBe('CASH');
    expect(cashReturn.feedReturn.walletCreditAmount).toBe(0);
    expect(cashReturn.feedReturn.cashRefundAmount).toBe(400);
    expect(cashReturn.feedReturn.recoveryAllocationId).toBeUndefined();
    expect(await Ledger.countDocuments({ cooperativeId: coop._id })).toBe(ledgerCountBefore);
    expect(await FeedRecoveryAllocation.countDocuments({ cooperativeId: coop._id })).toBe(allocCountBefore);

    await expect(feedReturnService.createFeedReturn({
      originalTransactionId: cashLine._id,
      quantity: 3,
      restockQuantity: 3,
      amount: 601,
      reason: 'over value',
      createdBy: userId,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'FEED_RETURN_CAP_EXCEEDED' });

    // Closed-period return: credit wallet once, reversal credit in next open
    // settlement, closed settlement unchanged.
    const env = await createBase();
    const saleLine = await createLegacyBalanceFeed({
      coop: env.coop, farmer: env.farmer, product: env.product, userId: env.userId,
      date: '2025-12-10', quantity: 10,
    }); // legacy wallet debit 2000
    await postMilk({ coop: env.coop, farmer: env.farmer, userId: env.userId, date: '2025-12-05', amount: 3000 });
    await generateApproveSettle({ coop: env.coop, userId: env.userId, year: 2025, month: 12 });
    const dec = await settlementFor({ coop: env.coop, farmer: env.farmer, year: 2025, month: 12 });
    expect(dec.settlementAmount).toBe(1000);
    await payAndConfirm({ settlement: dec, userId: env.userId, coop: env.coop, amount: 1000 });
    const batch = await SettlementBatch.findOne({ cooperativeId: env.coop._id, year: 2025, month: 12 });
    await settlementService.closeBatch(batch._id, env.userId, env.coop._id);
    const decBefore = await Settlement.findById(dec._id).lean();

    const closedReturn = await feedReturnService.createFeedReturn({
      originalTransactionId: saleLine._id,
      quantity: 2.5, // 500 value
      restockQuantity: 0,
      writeOffQuantity: 2.5,
      amount: 500,
      reason: 'Late return after close',
      createdBy: env.userId,
      cooperativeId: env.coop._id,
    });
    expect(closedReturn.feedReturn.walletCreditAmount).toBe(500);
    expect(closedReturn.allocation.year).toBe(2026);
    expect(closedReturn.allocation.month).toBe(1);
    expect(closedReturn.allocation.kind).toBe('REVERSAL_CREDIT');
    expect(await walletBalance(env.coop, env.farmer)).toBe(500);
    const decAfter = await Settlement.findById(dec._id).lean();
    expect(decAfter.settlementAmount).toBe(decBefore.settlementAmount);
    expect(decAfter.amountPaid).toBe(decBefore.amountPaid);
    expect(String(decAfter.updatedAt)).toBe(String(decBefore.updatedAt));

    await postMilk({ coop: env.coop, farmer: env.farmer, userId: env.userId, date: '2026-01-05', amount: 1000 });
    await generateApproveSettle({ coop: env.coop, userId: env.userId, year: 2026, month: 1 });
    const jan = await settlementFor({ coop: env.coop, farmer: env.farmer, year: 2026, month: 1 });
    expect(jan.feedRecovery).toBe(-500); // credit increases entitlement
    expect(jan.settlementEntitlement).toBe(1500);
    expect(jan.settlementAmount).toBe(1500);
    expect(await walletBalance(env.coop, env.farmer)).toBe(0);

    // Concurrent returns on the same line must respect cumulative quantity cap.
    const envC = await createBase();
    const lineC = await createLegacyBalanceFeed({
      coop: envC.coop, farmer: envC.farmer, product: envC.product, userId: envC.userId,
      date: '2025-12-10', quantity: 10,
    });
    const attempts = await Promise.allSettled([
      feedReturnService.createFeedReturn({
        originalTransactionId: lineC._id, quantity: 6, restockQuantity: 0, writeOffQuantity: 6,
        amount: 1200, reason: 'race-a', createdBy: envC.userId, cooperativeId: envC.coop._id,
      }),
      feedReturnService.createFeedReturn({
        originalTransactionId: lineC._id, quantity: 6, restockQuantity: 0, writeOffQuantity: 6,
        amount: 1200, reason: 'race-b', createdBy: envC.userId, cooperativeId: envC.coop._id,
      }),
    ]);
    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await FeedReturn.find({ originalTransactionId: lineC._id }).lean()).toHaveLength(1);
    expect(await walletBalance(envC.coop, envC.farmer)).toBe(-800);
  });

  it('M4 payment lifecycle, partial/overpayment concurrency, closed settlement liability, reversals and adjustments', async () => {
    const { coop, farmer, userId } = await createBase();
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 4000 });
    await generateApproveSettle({ coop, userId, year: 2025, month: 12 });
    const settlement = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    expect(settlement.settlementAmount).toBe(4000);
    expect(settlement.amountPaid).toBe(0);
    expect(await walletBalance(coop, farmer)).toBe(0);

    // Record/confirm partial 2500, pending 500 reserves without reducing liability.
    const pay1 = await payAndConfirm({ settlement, userId, coop, amount: 2500 });
    expect(pay1.settlement.amountPaid).toBe(2500);
    expect(pay1.settlement.outstandingLiability).toBe(1500);

    const pending = await payAndConfirm({ settlement, userId, coop, amount: 500, confirm: false });
    expect(pending.payment.status).toBe('PENDING');
    let snap = await Settlement.findById(settlement._id).lean();
    let liability = accountingReportService.shapeSettlement(snap);
    expect(liability.outstandingLiability).toBe(1500);
    expect(liability.pendingReserved).toBe(500);
    expect(liability.unreservedLiability).toBe(1000);

    // Fail releases reservation; cancel releases too; confirmed remains.
    await settlementService.failPayment(pending.payment._id, userId, coop._id, 'bank rejected');
    snap = await Settlement.findById(settlement._id).lean();
    expect(snap.pendingReserved).toBe(0);
    expect(snap.amountPaid).toBe(2500);
    const failedReplay = await settlementService.failPayment(pending.payment._id, userId, coop._id, 'ignored');
    expect(failedReplay.idempotentReplay).toBe(true);
    await expect(settlementService.confirmPayment(pending.payment._id, userId, 'x', coop._id))
      .rejects.toMatchObject({ code: 'PAYMENT_STATE_CONFLICT' });
    await expect(settlementService.cancelPayment(pending.payment._id, userId, coop._id))
      .rejects.toMatchObject({ code: 'PAYMENT_STATE_CONFLICT' });

    const pending2 = await payAndConfirm({ settlement, userId, coop, amount: 400, confirm: false });
    const cancelled = await settlementService.cancelPayment(pending2.payment._id, userId, coop._id, 'duplicate');
    expect(cancelled.idempotentReplay).toBeFalsy();
    snap = await Settlement.findById(settlement._id).lean();
    expect(snap.pendingReserved).toBe(0);

    // Over-reservation protected concurrently: only capacity 1500 remains.
    const race = await Promise.allSettled([
      payAndConfirm({ settlement, userId, coop, amount: 1000, confirm: false }),
      payAndConfirm({ settlement, userId, coop, amount: 1000, confirm: false }),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const racedPending = race.find((r) => r.status === 'fulfilled').value;
    snap = await Settlement.findById(settlement._id).lean();
    expect(snap.pendingReserved).toBe(1000);
    // Cancel the raced pending so we can confirm remaining.
    await settlementService.cancelPayment(racedPending.payment._id, userId, coop._id, 'release');

    // Confirm remaining 1500, then close batch; payment lifecycles continue.
    const payFinal = await payAndConfirm({ settlement, userId, coop, amount: 1500 });
    snap = await Settlement.findById(settlement._id).lean();
    expect(snap.amountPaid).toBe(4000);
    expect(snap.paymentStatus).toBe('PAID');
    const batch = await SettlementBatch.findOne({ cooperativeId: coop._id, year: 2025, month: 12 });
    await settlementService.closeBatch(batch._id, userId, coop._id);
    expect(await walletBalance(coop, farmer)).toBe(0);

    // Reverse 1000 confirmed payment on closed settlement: liability restored,
    // confirmed cash reduced, wallet unchanged, closed batch stays closed.
    const reversed = await settlementService.reversePayment(pay1.payment._id, userId, coop._id, 'wrong account', 'REV-1');
    expect(reversed.payment.status).toBe('REVERSED');
    expect(reversed.settlement.amountPaid).toBe(1500);
    expect(reversed.settlement.paymentStatus).toBe('PARTIALLY_PAID');
    expect(await walletBalance(coop, farmer)).toBe(0);
    const reverseReplay = await settlementService.reversePayment(pay1.payment._id, userId, coop._id, 'again');
    expect(reverseReplay.idempotentReplay).toBe(true);
    await expect(settlementService.reversePayment(pending2.payment._id, userId, coop._id, 'x'))
      .rejects.toMatchObject({ code: 'PAYMENT_STATE_CONFLICT' });

    // Payment after close works against unreversed 2500 payment? pay1 was 2500
    // reversed in full, so liability is 2500. Pay 1000 and confirm.
    const postClose = await payAndConfirm({ settlement, userId, coop, amount: 1000 });
    expect(postClose.settlement.amountPaid).toBe(2500);
    expect(postClose.settlement.outstandingLiability).toBe(1500);

    // Write-off dual control, cap at unreserved unpaid liability (1500).
    const requester = actor();
    const approver = actor();
    await expect(liabilityAdjustmentService.requestLiabilityAdjustment({
      settlementId: settlement._id,
      kind: 'WRITE_OFF',
      amount: 1600,
      reason: 'too much',
      requestedBy: requester,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'WRITE_OFF_CAPACITY_EXCEEDED' });

    const wo = await liabilityAdjustmentService.requestLiabilityAdjustment({
      settlementId: settlement._id,
      kind: 'WRITE_OFF',
      amount: 1000,
      reason: 'hardship',
      requestedBy: requester,
      cooperativeId: coop._id,
      idempotencyKey: 'wo-1',
    });
    await expect(liabilityAdjustmentService.approveLiabilityAdjustment({
      adjustmentId: wo.adjustment._id,
      approverId: requester,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'DUAL_CONTROL_REQUIRED' });

    // Pending payment reserves 500, so write-off 1000 at approval would fit only
    // 1500 - 0 currently; create pending 500 then write-off cap becomes 1000.
    const pendingAfterClose = await payAndConfirm({ settlement, userId, coop, amount: 500, confirm: false });
    await expect(liabilityAdjustmentService.requestLiabilityAdjustment({
      settlementId: settlement._id,
      kind: 'WRITE_OFF',
      amount: 1100,
      reason: 'exceeds unreserved with pending',
      requestedBy: requester,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'WRITE_OFF_CAPACITY_EXCEEDED' });

    const approved = await liabilityAdjustmentService.approveLiabilityAdjustment({
      adjustmentId: wo.adjustment._id,
      approverId: approver,
      cooperativeId: coop._id,
      notes: 'approved',
    });
    expect(approved.settlement.writtenOffNet).toBe(1000);
    expect(approved.settlement.amountPaid).toBe(2500); // write-off does not change cash
    expect(approved.settlement.pendingReserved).toBe(500);
    expect(await walletBalance(coop, farmer)).toBe(0);

    // Reinstatement capped by net written-off discharge, restored liability.
    await expect(liabilityAdjustmentService.requestLiabilityAdjustment({
      settlementId: settlement._id,
      kind: 'REINSTATEMENT',
      amount: 1001,
      reason: 'too much',
      requestedBy: requester,
      cooperativeId: coop._id,
    })).rejects.toMatchObject({ code: 'REINSTATEMENT_CAP_EXCEEDED' });
    const reinst = await liabilityAdjustmentService.requestLiabilityAdjustment({
      settlementId: settlement._id,
      kind: 'REINSTATEMENT',
      amount: 400,
      reason: 'corrected',
      requestedBy: requester,
      cooperativeId: coop._id,
    });
    const reinstApproved = await liabilityAdjustmentService.approveLiabilityAdjustment({
      adjustmentId: reinst.adjustment._id,
      approverId: approver,
      cooperativeId: coop._id,
    });
    expect(reinstApproved.settlement.writtenOffNet).toBe(600);
    snap = await Settlement.findById(settlement._id).lean();
    expect(snap.amountPaid).toBe(2500);
    // Confirm pending 500: amountPaid 3000, outstanding 400 (4000-3000-600).
    await settlementService.confirmPayment(pendingAfterClose.payment._id, userId, 'ref', coop._id);
    snap = await Settlement.findById(settlement._id).lean();
    liability = accountingReportService.shapeSettlement(snap);
    expect(liability.amountPaid).toBe(3000);
    expect(liability.writtenOffNet).toBe(600);
    expect(liability.outstandingLiability).toBe(400);
    expect(liability.pendingReserved).toBe(0);
    expect(await walletBalance(coop, farmer)).toBe(0);
  });

  it('Scenario I: liabilities survive close across periods and confirmed cash reconciles exactly', async () => {
    const { coop, farmer, userId } = await createBase();
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 2000 });
    await generateApproveSettle({ coop, userId, year: 2025, month: 12 });
    const dec = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    await payAndConfirm({ settlement: dec, userId, coop, amount: 500 });
    await settlementService.closeBatch(
      (await SettlementBatch.findOne({ cooperativeId: coop._id, year: 2025, month: 12 }))._id,
      userId, coop._id
    );

    await postMilk({ coop, farmer, userId, date: '2026-01-05', amount: 1000 });
    await generateApproveSettle({ coop, userId, year: 2026, month: 1 });
    const jan = await settlementFor({ coop, farmer, year: 2026, month: 1 });
    await payAndConfirm({ settlement: jan, userId, coop, amount: 400 });
    await settlementService.closeBatch(
      (await SettlementBatch.findOne({ cooperativeId: coop._id, year: 2026, month: 1 }))._id,
      userId, coop._id
    );

    // Feb payments clear liabilities on closed Dec (1500) and Jan (600), plus
    // Feb milk 1200 settled and paid. Total confirmed cash = 4200.
    await payAndConfirm({ settlement: dec, userId, coop, amount: 1500, key: 'feb-dec' });
    await payAndConfirm({ settlement: jan, userId, coop, amount: 600, key: 'feb-jan' });
    await postMilk({ coop, farmer, userId, date: '2026-02-05', amount: 1200 });
    await generateApproveSettle({ coop, userId, year: 2026, month: 2 });
    const feb = await settlementFor({ coop, farmer, year: 2026, month: 2 });
    await payAndConfirm({ settlement: feb, userId, coop, amount: 1200, key: 'feb-feb' });

    const liabilities = await accountingReportService.fetchLiabilitiesReport({ cooperativeId: coop._id });
    expect(liabilities.summary.totalOutstandingLiability).toBe(0);
    expect(liabilities.summary.totalConfirmedPaid).toBe(4200);
    expect(liabilities.summary.totalSettlementAmount).toBe(4200);
    expect(await walletBalance(coop, farmer)).toBe(0);

    const payments = await accountingReportService.fetchPaymentsReport({ cooperativeId: coop._id });
    expect(payments.summary.byStatus.CONFIRMED.amount).toBe(4200);
    expect(await Payment.distinct('status', { cooperativeId: coop._id })).toEqual(['CONFIRMED']);
  });

  it('reports, legacy unbaselined exceptions, bank instructions and dry-run reconciliation fixture', async () => {
    const { coop, farmer, product, userId } = await createBase();
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 3000 });
    await syncFeed({ coop, farmer, product, userId, date: '2025-12-10', quantity: 5 }); // 1000
    await generateApproveSettle({ coop, userId, year: 2025, month: 12 });
    const dec = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    await payAndConfirm({ settlement: dec, userId, coop, amount: 500 });
    // farmer lacks bank details: bank instructions should block missing account
    const instr = await accountingReportService.getBankPaymentInstructions({
      cooperativeId: coop._id, year: 2025, month: 12,
    });
    expect(instr.rows).toHaveLength(1);
    expect(instr.rows[0].netPayout).toBe(1500);
    expect(instr.rows[0].confirmedPaid).toBe(500);
    expect(instr.rows[0].outstandingLiability).toBe(1500);
    expect(instr.report.labels.confirmedCashPaid).toMatch(/Confirmed cash/i);

    const recovery = await accountingReportService.fetchFeedRecoveryReport({
      cooperativeId: coop._id,
      feedPeriodYear: 2025,
      feedPeriodMonth: 12,
    });
    expect(recovery.summary.feedPeriodRevenue).toBe(1000);
    expect(recovery.feedPeriods[0].periodKey).toBe('2025-12-22');
    expect(recovery.feedPeriods[0].paymentMethod).toBe('balance');
    expect(recovery.allocations).toHaveLength(1);
    expect(recovery.allocations[0].status).toBe('APPLIED');

    // Historical dry-run: legacy settlement with transfer 1000 but payable
    // 2000, scalar amountPaid missing, confirmed payment 400.
    const base = {
      ledgers: [
        { _id: 'l1', farmerId: 'f1', type: 'MILK_CREDIT', amount: 2000, runningBalance: 2000, postingSeq: 1 },
        { _id: 'l2', farmerId: 'f1', type: 'SETTLEMENT', amount: -1000, runningBalance: 1000, settlementId: 's1' },
        { _id: 'l3', farmerId: 'f1', type: 'FEED_CASH_SALE', amount: -500, runningBalance: 500 },
      ],
      farmerBalances: { f1: 1000 },
      settlements: [{
        _id: 's1', settlementNumber: 'LEGACY-1', status: 'SETTLED', accountingVersion: 1,
        batchId: 'b1', amountPayable: 2000, payableToFarmer: 2000, totalPayable: 2000,
        ledgerEntryId: 'l2',
      }],
      batches: [{ _id: 'b1', status: 'CLOSED' }],
      payments: [
        { _id: 'p1', settlementId: 's1', amount: 400, status: 'CONFIRMED' },
        { _id: 'p2', settlementId: 's1', amount: 100, status: 'PENDING' },
      ],
      feedTransactions: [{
        _id: 't1', type: 'feed', status: 'completed', paymentMethod: 'balance', cost: 500,
        receipt_num: 'R1',
      }],
      allocations: [],
      manualFeedDeductions: [{ _id: 'm1', farmerId: 'f1', amount: -50 }],
    };
    const result = reconcileSnapshot(base);
    expect(result.dryRun).toBe(true);
    expect(result.mutationPerformed).toBe(false);
    expect(result.exceptionCountsByCode.NON_WALLET_LEDGER_ROW).toBe(1);
    expect(result.exceptionCountsByCode.PAYABLE_EXCEEDS_TRANSFER).toBe(1);
    expect(result.exceptionCountsByCode.MISSING_SCALAR_AMOUNT_PAID).toBe(1);
    expect(result.exceptionCountsByCode.UNPROVABLE_LEGACY_FEED_PERIOD).toBe(1);
    expect(result.exceptionCountsByCode.CLOSED_BATCH_UNPAID_LIABILITY).toBe(1);
    expect(result.exceptionCountsByCode.MANUAL_FEED_DEDUCTION_WITHOUT_SALE).toBe(1);
    expect(result.baselines[0].recognizedSettlementAmount).toBe(1000);
    expect(result.baselines[0].confirmedCashPaid).toBe(400);
    expect(result.baselines[0].unpaidLiability).toBe(600);
    expect(result.baselines[0].proposedBaseline).toMatchObject({
      accountingVersion: 2,
      settlementAmount: 1000,
      amountPaid: 400,
      pendingReserved: 100,
    });
  });

  it('concurrent settlement lock and allocation serialize; online purchase idempotency replays safely', async () => {
    const { coop, farmer, product, userId } = await createBase();
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 5000 });
    const generated = await settlementService.generateSettlements(coop._id, 2025, 12, userId);
    const batchId = generated.batch._id;
    await settlementService.approveBatch(batchId, userId, coop._id);

    // Concurrent lock and late allocation against the same Dec 2025 batch.
    const lockPromise = settlementService.settleBatch(batchId, userId, coop._id);
    const salePromise = syncFeed({ coop, farmer, product, userId, date: '2025-12-10', quantity: 5 }); // 1000
    const [lockResult, saleResult] = await Promise.allSettled([lockPromise, salePromise]);
    expect(lockResult.status).toBe('fulfilled');
    expect(saleResult.status).toBe('fulfilled');
    expect(saleResult.value.conflicts).toHaveLength(0);
    const saleTx = await Transaction.findById(saleResult.value.results[0].data._id).lean();
    const alloc = await FeedRecoveryAllocation.findOne({ transactionId: saleTx._id }).lean();
    // Either allocation landed in Dec before lock (and was claimed by lock)
    // or it was redirected to earliest open Jan; never lost or double-applied.
    if (alloc.year === 2025) {
      expect(alloc.status).toBe('APPLIED');
    } else {
      expect([2026]).toContain(alloc.year);
      expect(alloc.month).toBe(1);
      expect(alloc.status).toBe('PLANNED');
    }
    const dec = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    expect([4000, 5000]).toContain(dec.settlementAmount);
    expect(dec.settlementAmount).toBe(5000 - (dec.feedRecovery || 0));

    // Online purchase same client idempotency replay returns duplicate and
    // does not double-debit stock/wallet/allocation.
    const env = await createBase();
    const first = await onlinePurchase({ coop: env.coop, farmer: env.farmer, product: env.product, userId: env.userId, quantity: 2, key: 'online-idem-1' });
    const second = await onlinePurchase({ coop: env.coop, farmer: env.farmer, product: env.product, userId: env.userId, quantity: 2, key: 'online-idem-1' });
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(first.feedAccountingModel).toBe('DEFERRED_DEBT');
    expect(first.walletUnchanged).toBe(true);
    expect(first.outstandingFeedDebt).toBe(400);
    expect(await walletBalance(env.coop, env.farmer)).toBe(0);
    expect(await Ledger.countDocuments({ cooperativeId: env.coop._id, type: 'FEED_DEBIT' })).toBe(0);
    expect((await Inventory.findById(env.product._id).lean()).stock).toBe(998);
    expect(await FeedRecoveryAllocation.countDocuments({ cooperativeId: env.coop._id })).toBe(1);
    expect(await Transaction.countDocuments({ cooperativeId: env.coop._id, type: 'feed' })).toBe(1);
  });

  it('closed Dec period stays immutable; Dec 30 deferred feed debt in Dec23-Jan22 recovers once in January across duplicate sync retries', async () => {
    const { coop, farmer, product, userId } = await createBase();
    // Closed historical period (Dec 2025) mirrors the immutable Dec 22 period
    // rule; build the exact pre-purchase wallet of 11,749.
    await postMilk({ coop, farmer, userId, date: '2025-11-05', amount: 11749 });
    await postMilk({ coop, farmer, userId, date: '2025-12-05', amount: 100 });
    await generateApproveSettle({ coop, userId, year: 2025, month: 12 });
    const dec = await settlementFor({ coop, farmer, year: 2025, month: 12 });
    expect(dec.settlementAmount).toBe(100);
    expect(dec.feedRecovery).toBe(0);
    await payAndConfirm({ settlement: dec, userId: userId, coop, amount: 100 });
    await settlementService.closeBatch(
      (await SettlementBatch.findOne({ cooperativeId: coop._id, year: 2025, month: 12 }))._id,
      userId, coop._id
    );
    expect(await walletBalance(coop, farmer)).toBe(11749);
    const decSnapshot = await Settlement.findById(dec._id).lean();

    // Dec 30 offline feed purchase belongs to feed period Dec 23 - Jan 22.
    const syncKey = 'dec30-feed-350';
    const firstSync = await syncFeed({
      coop, farmer, product, userId, date: '2025-12-30', quantity: 1.75, key: syncKey,
    });
    expect(firstSync.conflicts).toHaveLength(0);
    const feedTx = await Transaction.findById(firstSync.results[0].data._id).lean();
    expect(feedTx.feedAccountingModel).toBe('DEFERRED_DEBT');
    expect(feedTx.cost).toBe(350);
    expect(feedTx.collectionDate).toBe('2025-12-30');
    expect(feedTx.feedPeriod.periodKey).toBe('2026-01-22');
    const alloc = await FeedRecoveryAllocation.findOne({ transactionId: feedTx._id }).lean();
    expect(alloc).toMatchObject({
      kind: 'ORIGINAL',
      intendedYear: 2026,
      intendedMonth: 1,
      year: 2026,
      month: 1,
      amount: 350,
      delta: 350,
      status: 'PLANNED',
    });
    expect(await walletBalance(coop, farmer)).toBe(11749);
    expect(await Ledger.countDocuments({ cooperativeId: coop._id, type: 'FEED_DEBIT' })).toBe(0);
    expect(await Transaction.countDocuments({ cooperativeId: coop._id, type: 'feed' })).toBe(1);

    // Repeated offline sync retry creates no second sale line or debt record.
    const retrySync = await syncFeed({
      coop, farmer, product, userId, date: '2025-12-30', quantity: 1.75, key: syncKey,
    });
    expect(retrySync.results[0].status).toBe('duplicate');
    expect(await Transaction.countDocuments({ cooperativeId: coop._id, type: 'feed' })).toBe(1);
    expect(await FeedRecoveryAllocation.countDocuments({ cooperativeId: coop._id })).toBe(1);
    expect(await walletBalance(coop, farmer)).toBe(11749);

    const decAfterPurchase = await Settlement.findById(dec._id).lean();
    expect(decAfterPurchase.settlementAmount).toBe(decSnapshot.settlementAmount);
    expect(decAfterPurchase.feedRecovery).toBe(0);
    expect(decAfterPurchase.amountPaid).toBe(decSnapshot.amountPaid);
    expect(String(decAfterPurchase.updatedAt)).toBe(String(decSnapshot.updatedAt));

    // January milk settlement recovers the 350 deferred feed debt exactly once.
    await postMilk({ coop, farmer, userId, date: '2026-01-05', amount: 1000 });
    await generateApproveSettle({ coop, userId, year: 2026, month: 1 });
    const jan = await settlementFor({ coop, farmer, year: 2026, month: 1 });
    expect(jan.feedRecovery).toBe(350);
    expect(jan.milkEarnings).toBe(1000);
    expect(jan.settlementEntitlement).toBe(650);
    expect(jan.settlementAmount).toBe(650);
    expect(jan.deferredFeedRecovery).toBe(350);
    // Wallet clearly shows the 350 recovery only at January settlement lock:
    // 11749 + Jan milk 1000 - settlement transfer (650 + 350) = 11749.
    expect(await walletBalance(coop, farmer)).toBe(11749);
    const janSettlementTransfers = await Ledger.find({
      cooperativeId: coop._id, settlementId: jan._id, type: 'SETTLEMENT',
    }).lean();
    expect(janSettlementTransfers).toHaveLength(1);
    expect(janSettlementTransfers[0].amount).toBe(-1000);
    expect(await Ledger.countDocuments({ cooperativeId: coop._id, type: 'FEED_DEBIT' })).toBe(0);
    const appliedAlloc = await FeedRecoveryAllocation.findOne({ transactionId: feedTx._id }).lean();
    expect(appliedAlloc.status).toBe('APPLIED');
    const decFinal = await Settlement.findById(dec._id).lean();
    expect(decFinal.feedRecovery).toBe(0);
    expect(decFinal.settlementAmount).toBe(decSnapshot.settlementAmount);
    expect(String(decFinal.updatedAt)).toBe(String(decSnapshot.updatedAt));

    // A later February settlement never recovers the same debt again.
    await postMilk({ coop, farmer, userId, date: '2026-02-05', amount: 500 });
    await generateApproveSettle({ coop, userId, year: 2026, month: 2 });
    const feb = await settlementFor({ coop, farmer, year: 2026, month: 2 });
    expect(feb.feedRecovery).toBe(0);
    expect(feb.settlementAmount).toBe(500);
    expect(feb.deferredFeedRecovery).toBe(0);
    // Feb milk 500 is paid out and the prior 11749 wallet is preserved.
    expect(await walletBalance(coop, farmer)).toBe(11749);
    expect(await FeedRecoveryAllocation.countDocuments({ cooperativeId: coop._id })).toBe(1);
    expect(await Ledger.countDocuments({ cooperativeId: coop._id, type: 'FEED_DEBIT' })).toBe(0);

    // Exact requested calendar boundary: Dec 30 2026 purchase belongs to the
    // Dec 23 2026 - Jan 22 2027 feed period and January 2027 settlement.
    const env2026 = await createBase();
    const sync2026 = await syncFeed({
      coop: env2026.coop,
      farmer: env2026.farmer,
      product: env2026.product,
      userId: env2026.userId,
      date: '2026-12-30',
      quantity: 1.75,
      key: 'dec30-2026-feed-350',
    });
    expect(sync2026.conflicts).toHaveLength(0);
    const tx2026 = await Transaction.findById(sync2026.results[0].data._id).lean();
    expect(tx2026.feedPeriod.periodKey).toBe('2027-01-22');
    expect(tx2026.feedPeriod.periodStart).toBe('2026-12-23');
    const alloc2026 = await FeedRecoveryAllocation.findOne({ transactionId: tx2026._id }).lean();
    expect(alloc2026).toMatchObject({
      kind: 'ORIGINAL',
      intendedYear: 2027,
      intendedMonth: 1,
      year: 2027,
      month: 1,
    });
    await postMilk({ coop: env2026.coop, farmer: env2026.farmer, userId: env2026.userId, date: '2026-12-05', amount: 100 });
    await settlementService.generateSettlements(env2026.coop._id, 2026, 12, env2026.userId);
    const dec2026 = await settlementFor({ coop: env2026.coop, farmer: env2026.farmer, year: 2026, month: 12 });
    expect(dec2026.feedRecovery).toBe(0);
    expect(dec2026.settlementAmount).toBe(100);
    expect(await walletBalance(env2026.coop, env2026.farmer)).toBe(100);
    const allocAfterDecGenerate = await FeedRecoveryAllocation.findById(alloc2026._id).lean();
    expect(allocAfterDecGenerate.status).toBe('PLANNED');
    expect(allocAfterDecGenerate.year).toBe(2027);
  });
});
