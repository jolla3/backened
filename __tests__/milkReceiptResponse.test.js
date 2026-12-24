jest.mock('../models/transaction', () => ({}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/porter', () => ({}));
jest.mock('../services/posService', () => ({
  recordMilkTransaction: jest.fn(),
}));
jest.mock('../validators/posValidator', () => ({
  milkTransactionSchema: { validate: jest.fn((value) => ({ value })) },
  farmerCodeSchema: { validate: jest.fn((value) => ({ value })) },
}));
jest.mock('../utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

const Farmer = require('../models/farmer');
const { recordMilkTransaction: recordMilkTxService } = require('../services/posService');
const { recordMilkTransaction } = require('../controllers/posController');

const COOPERATIVE_ID = '64b000000000000000000001';

describe('POS milk receipt response contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const farmer = { _id: '64b000000000000000000002', name: 'Jane Farmer', farmer_code: 'F-001' };
    Farmer.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(farmer),
      }),
    });
    Farmer.find.mockReturnValue({
      select: jest.fn().mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([farmer]),
        }),
      }),
    });
  });

  it('returns the canonical printable receipt while preserving existing receipt fields', async () => {
    const printable = 'MILK DELIVERY RECEIPT\nReceipt: M-001\nMilk: 12.0 L';
    recordMilkTxService.mockResolvedValue({
      transaction: { _id: '64b000000000000000000003' },
      receiptNum: 'M-001',
      serverSeqNum: 'SEQ-1',
      qrUrl: 'https://example.invalid/verify/M-001',
      qrImage: 'data:image/png;base64,abc',
      farmer_code: 'F-001',
      farmer_name: 'Jane Farmer',
      newBalance: 1250,
      receipt: {
        printable,
        sms: 'SMS receipt text',
        thermalReceipt: null,
      },
    });

    const req = {
      body: {
        farmer_code: 'F-001',
        litres: 12,
        porter_id: '64b000000000000000000004',
        zone: 'North',
        device_seq_num: 1,
        timestamp_local: '2026-12-17T08:00:00.000Z',
        cooperativeId: COOPERATIVE_ID,
      },
      user: { id: 'porter-1', cooperativeId: COOPERATIVE_ID },
      device: { uuid: 'DEV-001', approved: true, revoked: false, branch: null },
      branch_id: null,
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await recordMilkTransaction(req, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      receipt: expect.objectContaining({
        printable,
        preview: 'SMS receipt text',
        receiptNum: 'M-001',
        thermalData: null,
        qrImage: 'data:image/png;base64,abc',
      }),
    }));
  });
});
