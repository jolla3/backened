jest.mock('../models/auditLog', () => ({ findOne: jest.fn() }));
jest.mock('../models/transaction', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
  countDocuments: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/porter', () => ({ findOne: jest.fn(), updateOne: jest.fn() }));
jest.mock('../models/inventory', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../models/ledger', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/device', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../services/transactionService', () => ({
  getActiveRateVersion: jest.fn(),
  recordMilkTransaction: jest.fn(),
  syncOfflineTransactions: jest.fn(),
}));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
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
jest.mock('../services/gatewayService', () => ({
  ensureGatewayForDevice: jest.fn(),
  revokeGatewayForDevice: jest.fn(),
}));

const AuditLog = require('../models/auditLog');
const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Inventory = require('../models/inventory');
const Ledger = require('../models/ledger');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const SettlementBatch = require('../models/SettlementBatch');
const Cooperative = require('../models/cooperative');
const Device = require('../models/device');
const { getActiveRateVersion } = require('../services/transactionService');
const gatewayService = require('../services/gatewayService');
const { updateFarmerBalance } = require('../utils/ledgerUtils');

const { reconcileDeltas } = require('../services/syncService');
const posService = require('../services/posService');
const deviceService = require('../services/deviceService');

const session = {
  inTransaction: () => true,
  endSession: jest.fn(),
};

const coop = { _id: 'coop-1', allowNegativeBalances: false };
const cooperativeQuery = () => ({ session: jest.fn().mockResolvedValue(coop) });
const sessionQuery = (value) => ({ session: jest.fn().mockResolvedValue(value) });
const thenableQuery = (value) => {
  const promise = Promise.resolve(value);
  return {
    session: jest.fn(() => promise),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(value),
  };
};

const farmer = {
  _id: 'farmer-1',
  cooperativeId: 'coop-1',
  farmer_code: 'F-1',
  name: 'Jane',
  currentBalance: 100,
};

describe('Batch 3 POS, devices and offline sync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    AuditLog.findOne.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      session: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(null),
    });
    Cooperative.findById.mockReturnValue(cooperativeQuery());
    getActiveRateVersion.mockResolvedValue({ rate: 50, rate_version_id: 'rv-1' });
    Ledger.create.mockResolvedValue([{ _id: 'ledger-1' }]);
    Transaction.create.mockImplementation(async ([doc]) => [{ _id: 'tx-1', ...doc }]);
    Transaction.updateOne.mockResolvedValue({});
    Porter.updateOne.mockResolvedValue({});
    updateFarmerBalance.mockResolvedValue({ _id: 'farmer-1' });
    const allocationQuery = (value) => ({
      session: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(value),
      }),
    });
    FeedRecoveryAllocation.findOne.mockReturnValue(allocationQuery(null));
    FeedRecoveryAllocation.create.mockImplementation(async ([doc]) => [{ _id: 'alloc-1', ...doc }]);
    SettlementBatch.findOne.mockReturnValue(sessionQuery({ _id: 'batch-1', status: 'OPEN', allocationRevision: 0 }));
    SettlementBatch.findOneAndUpdate.mockReturnValue(thenableQuery({ _id: 'batch-1', status: 'OPEN', allocationRevision: 1 }));
  });

  it('POS analytics only count completed milk transactions', async () => {
    Transaction.aggregate.mockResolvedValue([]);
    const analytics = new posService.POSAnalytics({ cooperativeId: 'coop-1' });
    expect(analytics.baseMatch).toMatchObject({
      type: 'milk',
      status: 'completed',
    });
  });

  it('payout chart metric aggregates payout rather than litres', async () => {
    Transaction.aggregate.mockResolvedValue([]);
    const analytics = new posService.POSAnalytics({ cooperativeId: 'coop-1' });

    await analytics.getPerformanceChartData({ entity: 'overall', period: 'day', metric: 'payout' });

    const pipeline = Transaction.aggregate.mock.calls[0][0];
    expect(pipeline[1].$group.total).toEqual({ $sum: '$payout' });
  });

  it('farmer search returns the projected current balance', async () => {
    const lean = jest.fn().mockResolvedValue([
      {
        _id: 'farmer-1',
        farmer_code: 'F-1',
        name: 'Jane',
        currentBalance: 250,
      },
    ]);
    const chain = {
      select: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean,
    };
    Farmer.find.mockReturnValue(chain);

    const rows = await posService.searchFarmersService('jan', 'coop-1');
    expect(Farmer.find).toHaveBeenCalledWith(
      expect.objectContaining({ cooperativeId: 'coop-1' })
    );
    expect(rows[0].balance).toBe(250);
  });

  it('rejects a milk delta without a farmer before any write', async () => {
    Transaction.findOne.mockReturnValue(sessionQuery(null));

    const result = await reconcileDeltas(
      [{ idempotency_key: 'k1', type: 'milk', litres: 2 }],
      'coop-1',
      session,
      { actorId: 'user-1' }
    );

    expect(result.conflicts).toEqual([
      { idempotency_key: 'k1', reason: 'farmer_required' },
    ]);
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Ledger.create).not.toHaveBeenCalled();
  });

  it('scopes duplicate detection to the cooperative', async () => {
    Transaction.findOne.mockReturnValue(sessionQuery({ _id: 'existing' }));

    const result = await reconcileDeltas(
      [{ idempotency_key: 'k1', type: 'milk', litres: 2, farmer_id: 'farmer-1' }],
      'coop-1',
      session
    );

    const filter = Transaction.findOne.mock.calls[0][0];
    expect(filter.cooperativeId).toBe('coop-1');
    expect(result.results[0].status).toBe('duplicate');
    expect(Transaction.create).not.toHaveBeenCalled();
  });

  it('uses authoritative product pricing and authenticated actor for feed sync', async () => {
    farmer.currentBalance = 5000;
    Transaction.findOne.mockReturnValue(sessionQuery(null));
    Farmer.findOne.mockReturnValue({ session: jest.fn().mockResolvedValue(farmer) });
    Inventory.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: 'product-1',
        price: 1200,
        stock: 10,
        category: 'Feed',
        name: 'Dairy Meal',
      }),
    });
    Inventory.findOneAndUpdate.mockResolvedValue({ _id: 'product-1', stock: 8 });

    const result = await reconcileDeltas(
      [
        {
          idempotency_key: 'feed-1',
          type: 'feed',
          product_id: 'product-1',
          quantity: 2,
          price: 1,
          farmer_id: 'farmer-1',
          createdBy: 'attacker',
        },
      ],
      'coop-1',
      session,
      { actorId: 'user-1' }
    );

    const doc = Transaction.create.mock.calls[0][0][0];
    expect(doc.cost).toBe(2400);
    expect(doc.createdBy).toBe('user-1');
    expect(doc.paymentMethod).toBe('balance');
    expect(result.results[0].status).toBe('success');
  });

  it('does not write a feed transaction when stock is insufficient', async () => {
    Transaction.findOne.mockReturnValue(sessionQuery(null));
    Farmer.findOne.mockReturnValue({ session: jest.fn().mockResolvedValue(farmer) });
    Inventory.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: 'product-1',
        price: 1200,
        stock: 1,
        category: 'Feed',
        name: 'Dairy Meal',
      }),
    });

    const result = await reconcileDeltas(
      [
        {
          idempotency_key: 'feed-2',
          type: 'feed',
          product_id: 'product-1',
          quantity: 2,
          farmer_id: 'farmer-1',
        },
      ],
      'coop-1',
      session
    );

    expect(result.conflicts[0].reason).toBe('insufficient_stock');
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Inventory.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('registers a device only inside its own cooperative', async () => {
    Device.findOne
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce({
        select: jest.fn().mockReturnThis(),
        lean: jest.fn().mockResolvedValue({ _id: 'other', cooperativeId: 'coop-2' }),
      });
    Cooperative.findById.mockResolvedValue({ _id: 'coop-1' });

    await expect(
      deviceService.registerDevice({
        deviceId: 'shared-uuid',
        cooperativeId: 'coop-1',
        adminId: 'user-1',
      })
    ).rejects.toThrow(/another cooperative/i);
  });

  it('provisions the gateway before marking a device approved', async () => {
    const events = [];
    const device = {
      _id: 'device-1',
      approved: false,
      revoked: false,
      save: jest.fn(async () => events.push('save')),
    };
    Cooperative.findById.mockResolvedValue({ _id: 'coop-1' });
    Device.findOne.mockReturnValue(thenableQuery(device));
    gatewayService.ensureGatewayForDevice.mockImplementation(async () => {
      events.push('gateway');
      return { gateway: { status: 'pending' }, secretToken: 'secret' };
    });

    await deviceService.approveDevice('device-1', 'coop-1');

    expect(events).toEqual(['gateway', 'save']);
    expect(device.approved).toBe(true);
  });

  it('lists devices with a cooperative filter', async () => {
    Device.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([{ _id: 'd1', uuid: 'U1', cooperativeId: 'coop-1' }]),
    });

    await deviceService.listDevices('coop-1', { status: 'approved' });
    expect(Device.find).toHaveBeenCalledWith(
      expect.objectContaining({ cooperativeId: 'coop-1', status: 'approved' })
    );
  });
});
