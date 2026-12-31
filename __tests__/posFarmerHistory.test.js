jest.mock('../models/transaction', () => ({ aggregate: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../models/farmer', () => ({ findOne: jest.fn() }));
jest.mock('../models/ledger', () => ({ aggregate: jest.fn(), findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/porter', () => ({}));
jest.mock('../models/rateVersion', () => ({}));
jest.mock('../models/counter', () => ({}));
jest.mock('../models/zone', () => ({}));
jest.mock('../models/cooperative', () => ({}));
jest.mock('../models/feedRecoveryAllocation', () => ({
  find: jest.fn(() => ({
    sort: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  })),
}));
jest.mock('../services/cumulativeMilkService', () => ({
  getCurrentMonthBoundaries: jest.fn(() => ({ startDate: '2026-12-01', endDate: '2026-12-31', year: 2026, month: 12 })),
  getCumulativeMilkForMonth: jest.fn().mockResolvedValue({ litres: 44.5 }),
}));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../services/receiptService', () => ({}));
jest.mock('../services/qrService', () => ({}));
jest.mock('../utils/receiptFormatter', () => ({ formatMilkReceipt: jest.fn() }));
jest.mock('../utils/receiptNumberGenerator', () => ({ generateReceiptNum: jest.fn() }));

const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const { getFarmerHistory } = require('../services/transactionService');

const farmerId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
const cooperativeId = new mongoose.Types.ObjectId('507f1f77bcf86cd799439022');
const farmer = {
  _id: farmerId,
  cooperativeId,
  farmer_code: 'F-001',
  name: 'Farmer One',
  phone: '0712345678',
  isActive: true,
};

const makeLedgerFindOne = () => ({
  sort: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(null),
});

beforeEach(() => {
  jest.clearAllMocks();
  Farmer.findOne.mockResolvedValue(farmer);
  Ledger.aggregate.mockResolvedValue([]);
  Ledger.findOne.mockImplementation(makeLedgerFindOne);
  Ledger.find.mockReturnValue({
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  });
  Transaction.countDocuments.mockResolvedValue(41);
  Transaction.aggregate
    .mockResolvedValueOnce([{}])
    .mockResolvedValueOnce([{
      _id: new mongoose.Types.ObjectId('507f1f77bcf86cd799439033'),
      receipt: 'RCPT-12345',
      date: new Date('2026-12-01T08:00:00.000Z'),
      collectionDate: '2026-12-01',
      collectionShift: 'AM',
      status: 'completed',
      type: 'milk',
      litres: 20.5,
      payout: 820,
      zone: 'Main',
      porterName: 'Porter One',
    }]);
});

describe('getFarmerHistory', () => {
  it('looks up a farmer by database ID and returns paginated mobile-compatible transactions', async () => {
    const result = await getFarmerHistory(farmerId.toString(), {
      limit: 20,
      offset: 20,
      cooperativeId: cooperativeId.toString(),
      byId: true,
    });

    expect(Farmer.findOne).toHaveBeenCalledWith({ _id: farmerId.toString() });
    expect(Transaction.countDocuments).toHaveBeenCalledWith({ farmer_id: farmerId, cooperativeId });
    expect(Transaction.aggregate).toHaveBeenCalledTimes(2);
    const transactionPipeline = Transaction.aggregate.mock.calls[1][0];
    expect(transactionPipeline).toContainEqual({ $skip: 20 });
    expect(transactionPipeline).toContainEqual({ $limit: 20 });
    expect(result.transactions[0]).toMatchObject({
      id: '507f1f77bcf86cd799439033',
      receiptNum: 'RCPT-12345',
      collectionDate: '2026-12-01',
      collectionShift: 'AM',
      status: 'completed',
      litres: 20.5,
      porter: 'Porter One',
    });
    expect(result.pagination).toEqual({ limit: 20, offset: 20, total: 41, hasMore: true });
    expect(result.summary).toMatchObject({ totalLitres: 0, transactionCount: 0 });
  });

  it('keeps the legacy farmer-code call signature working', async () => {
    await getFarmerHistory('F-001', 50, cooperativeId.toString());
    expect(Farmer.findOne).toHaveBeenCalledWith({ farmer_code: 'F-001' });
    expect(Transaction.aggregate.mock.calls[1][0]).toContainEqual({ $skip: 0 });
    expect(Transaction.aggregate.mock.calls[1][0]).toContainEqual({ $limit: 50 });
  });
});
