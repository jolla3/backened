jest.mock('../models/farmer', () => ({ create: jest.fn(), findById: jest.fn() }));
jest.mock('../models/ledger', () => ({ findOne: jest.fn(), aggregate: jest.fn() }));
jest.mock('../models/transaction', () => ({}));
jest.mock('../services/transactionService', () => ({}));

jest.mock('../models/porter', () => ({ findOne: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../models/zone', () => ({ findOneAndUpdate: jest.fn() }));
jest.mock('../models/inventory', () => ({ findOneAndUpdate: jest.fn(), findOne: jest.fn() }));

const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Zone = require('../models/zone');
const Inventory = require('../models/inventory');

const farmerService = require('../services/farmerService');
const porterService = require('../services/porterService');
const zoneService = require('../services/zoneService');
const inventoryService = require('../services/inventoryService');

describe('Batch 1 tenant isolation and mass-assignment guards', () => {
  beforeEach(() => jest.clearAllMocks());

  it('farmer creation ignores financial and ownership fields', async () => {
    Farmer.create.mockImplementation(async (doc) => ({ _id: 'f1', ...doc }));

    await farmerService.createFarmer(
      {
        name: 'Jane',
        farmer_code: 'F-1',
        cooperativeId: 'attacker-coop',
        currentBalance: 999999,
        lastLedgerId: 'forged',
        createdAt: '2000-01-01',
      },
      'coop-1'
    );

    const doc = Farmer.create.mock.calls[0][0];
    expect(doc.cooperativeId).toBe('coop-1');
    expect(doc.currentBalance).toBeUndefined();
    expect(doc.lastLedgerId).toBeUndefined();
    expect(doc.createdAt).toBeUndefined();
    expect(doc.name).toBe('Jane');
  });

  it('porter update cannot reassign cooperative, role or totals', async () => {
    Porter.findOne.mockResolvedValue({ _id: 'p1', cooperativeId: 'coop-1' });
    Porter.findByIdAndUpdate.mockResolvedValue({ _id: 'p1' });

    await porterService.updatePorter(
      'p1',
      {
        name: 'Porter A',
        cooperativeId: 'coop-2',
        role: 'ADMIN',
        totals: { litresCollected: 999 },
      },
      'coop-1'
    );

    const update = Porter.findByIdAndUpdate.mock.calls[0][1].$set;
    expect(update).toEqual({ name: 'Porter A' });
    expect(update.cooperativeId).toBeUndefined();
    expect(update.role).toBeUndefined();
    expect(update.totals).toBeUndefined();
  });

  it('zone update cannot reassign cooperative', async () => {
    Zone.findOneAndUpdate.mockResolvedValue({ _id: 'z1' });

    await zoneService.updateZone(
      'z1',
      { name: 'Zone A', cooperativeId: 'coop-2', isActive: false },
      'coop-1'
    );

    const filter = Zone.findOneAndUpdate.mock.calls[0][0];
    const update = Zone.findOneAndUpdate.mock.calls[0][1].$set;
    expect(filter).toEqual({ _id: 'z1', cooperativeId: 'coop-1' });
    expect(update.cooperativeId).toBeUndefined();
    expect(update.name).toBe('Zone A');
    expect(update.isActive).toBe(false);
  });

  it('stock deduction is cooperative-scoped and atomic', async () => {
    Inventory.findOneAndUpdate.mockResolvedValue({ _id: 'i1', name: 'Feed', stock: 4 });

    const product = await inventoryService.deductStock('i1', 2, 'user-1', 'coop-1');

    const filter = Inventory.findOneAndUpdate.mock.calls[0][0];
    const update = Inventory.findOneAndUpdate.mock.calls[0][1];
    expect(filter.cooperativeId).toBe('coop-1');
    expect(filter.stock).toEqual({ $gte: 2 });
    expect(update.$inc.stock).toBe(-2);
    expect(product.stock).toBe(4);
  });

  it('stock deduction fails when the product belongs to another cooperative', async () => {
    Inventory.findOneAndUpdate.mockResolvedValue(null);
    await expect(
      inventoryService.deductStock('i1', 2, 'user-1', 'coop-1')
    ).rejects.toThrow(/not found or insufficient stock/i);
  });
});
