jest.mock('../models/cooperative', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../models/auditLog', () => ({ create: jest.fn().mockResolvedValue({}) }));
jest.mock('../models/farmer', () => ({ findOne: jest.fn() }));
jest.mock('../models/porter', () => ({ create: jest.fn() }));

jest.mock('../models/transaction', () => ({ aggregate: jest.fn() }));
jest.mock('../models/rateVersion', () => ({}));
jest.mock('../models/ledger', () => ({}));
jest.mock('../services/transactionService', () => ({
  generateServerSeqNum: jest.fn(),
  getActiveRateVersion: jest.fn(),
}));
jest.mock('../services/cumulativeMilkService', () => ({ getCumulativeMilk: jest.fn() }));
jest.mock('../services/smsService', () => ({ queueSMS: jest.fn() }));
jest.mock('../utils/receiptNumberGenerator', () => ({ generateReceiptNum: jest.fn() }));
jest.mock('../utils/receiptFormatter', () => ({ formatMilkReceipt: jest.fn() }));

const bcrypt = require('bcryptjs');
const Cooperative = require('../models/cooperative');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Transaction = require('../models/transaction');
const AuditLog = require('../models/auditLog');

const cooperativeService = require('../services/cooperativeService');
const farmerService = require('../services/farmerService');
const porterService = require('../services/porterService');
const milkService = require('../services/milkService');

describe('Batch 2 cooperative settings and core records', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns the flat settings shape expected by the Settings screen', async () => {
    const coop = {
      _id: 'coop-1',
      name: 'Coop',
      registrationNumber: 'REG-1',
      county: 'Kiambu',
      location: { county: 'Kiambu', address: 'Town' },
      contact: { phone: '0700', email: 'a@b.com', manager: 'Mgr' },
      website: 'https://x',
      senderName: 'COOP',
      allowNegativeBalances: true,
      isActive: true,
      toObject() { return this; },
    };
    Cooperative.findById.mockResolvedValue(coop);

    const profile = await cooperativeService.getProfile('coop-1');
    expect(profile).toMatchObject({
      name: 'Coop',
      county: 'Kiambu',
      town: 'Town',
      phone: '0700',
      email: 'a@b.com',
      manager: 'Mgr',
      allowNegativeBalances: true,
    });
  });

  it('writes both county representations and honours explicit false values', async () => {
    Cooperative.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name: 'Coop', allowNegativeBalances: true }),
    });
    Cooperative.findByIdAndUpdate.mockImplementation(async (id, update) => ({
      _id: id,
      ...update.$set,
      toObject() { return this; },
    }));

    await cooperativeService.updateProfile('coop-1', {
      county: 'Nairobi',
      allowNegativeBalances: false,
      town: '',
    }, { id: 'user-1' });

    const update = Cooperative.findByIdAndUpdate.mock.calls[0][1].$set;
    expect(update.county).toBe('Nairobi');
    expect(update['location.county']).toBe('Nairobi');
    expect(update['location.address']).toBe('');
    expect(update.allowNegativeBalances).toBe(false);
    expect(AuditLog.create).toHaveBeenCalled();
  });

  it('deactivates a farmer instead of hard deleting historical records', async () => {
    const farmer = { _id: 'f1', cooperativeId: 'coop-1', isActive: true, save: jest.fn() };
    Farmer.findOne.mockResolvedValue(farmer);

    await farmerService.deleteFarmer('f1', 'coop-1');
    expect(farmer.isActive).toBe(false);
    expect(farmer.save).toHaveBeenCalled();
  });

  it('hashes porter PINs on creation', async () => {
    Porter.create.mockImplementation(async (doc) => ({ _id: 'p1', ...doc }));

    await porterService.createPorter({ name: 'P', phone: '0700', pin: '1234' }, 'coop-1');

    const doc = Porter.create.mock.calls[0][0];
    expect(doc.pin).not.toBe('1234');
    expect(await bcrypt.compare('1234', doc.pin)).toBe(true);
    expect(doc.role).toBe('porter');
  });

  it('daily milk totals only include completed transactions', async () => {
    Cooperative.findById.mockResolvedValue({ _id: 'coop-1' });
    Transaction.aggregate.mockResolvedValue([{ totalLitres: 5, totalPayout: 100, transactionCount: 1 }]);

    await milkService.getDailyTotal('coop-1', '2026-12-01');
    const match = Transaction.aggregate.mock.calls[0][0][0].$match;
    expect(match.status).toBe('completed');
    expect(match.type).toBe('milk');
  });

  it('monthly milk summaries only include completed transactions', async () => {
    Cooperative.findById.mockResolvedValue({ _id: 'coop-1' });
    Transaction.aggregate.mockResolvedValue([]);

    await milkService.getMonthlySummary(2026, 12, 'coop-1');
    const match = Transaction.aggregate.mock.calls[0][0][0].$match;
    expect(match.status).toBe('completed');
  });
});
