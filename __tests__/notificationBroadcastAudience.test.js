jest.mock('../models/farmer', () => ({
  find: jest.fn(),
}));
jest.mock('../models/transaction', () => ({
  distinct: jest.fn(),
}));
jest.mock('../services/smsService', () => ({
  queueSMS: jest.fn(),
}));
jest.mock('../utils/phoneUtils', () => ({
  normalizePhone: jest.fn((phone) => `normalized:${phone}`),
}));
jest.mock('../utils/dateUtils', () => ({
  getKenyaDateString: jest.fn(() => '2026-12-11'),
}));

const Farmer = require('../models/farmer');
const Transaction = require('../models/transaction');
const smsService = require('../services/smsService');
const notificationService = require('../services/notificationService');

const COOPERATIVE_ID = '64d000000000000000000001';
const FARMER_A = '64d000000000000000000011';
const FARMER_B = '64d000000000000000000012';
const ADMIN_ID = '64d000000000000000000021';

const farmerQuery = (farmers) => {
  const query = {
    select: jest.fn(() => query),
    lean: jest.fn().mockResolvedValue(farmers),
  };
  return query;
};

const sampleFarmers = [
  { _id: FARMER_A, name: 'Farmer A', farmer_code: 'F001', phone: '0712345678' },
  { _id: FARMER_B, name: 'Farmer B', farmer_code: 'F002', phone: '0723456789' },
];

describe('broadcast SMS audience selection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Farmer.find.mockReturnValue(farmerQuery(sampleFarmers));
    smsService.queueSMS.mockResolvedValue({ jobId: 'sms-job', queued: true });
  });

  it('preserves the all-farmers behavior when audience is omitted', async () => {
    const result = await notificationService.sendBroadcast({
      message: 'Cooperative notice',
      cooperativeId: COOPERATIVE_ID,
      adminId: ADMIN_ID,
    });

    expect(Transaction.distinct).not.toHaveBeenCalled();
    expect(Farmer.find).toHaveBeenCalledWith({
      cooperativeId: COOPERATIVE_ID,
      isActive: true,
      phone: { $exists: true, $nin: [null, ''] },
    });
    expect(result).toMatchObject({ total: 2, queued: 2, failed: 0 });
    expect(result.details).toEqual([
      { name: 'Farmer A', farmerCode: 'F001', phone: '0712345678', status: 'queued' },
      { name: 'Farmer B', farmerCode: 'F002', phone: '0723456789', status: 'queued' },
    ]);
    expect(result.details.every((detail) => !Object.prototype.hasOwnProperty.call(detail, 'farmerId'))).toBe(true);
    expect(Farmer.find.mock.results[0].value.select).toHaveBeenCalledWith('_id phone name farmer_code');
    expect(smsService.queueSMS).toHaveBeenCalledTimes(2);
  });

  it('targets distinct farmers with completed milk deliveries in the current Nairobi month', async () => {
    Transaction.distinct.mockResolvedValue([FARMER_A, FARMER_B]);

    const result = await notificationService.sendBroadcast({
      message: 'Milk supplier notice',
      cooperativeId: COOPERATIVE_ID,
      adminId: ADMIN_ID,
      audience: 'milk_deliverers_this_month',
    });

    expect(Transaction.distinct).toHaveBeenCalledWith('farmer_id', {
      cooperativeId: COOPERATIVE_ID,
      type: 'milk',
      status: 'completed',
      collectionDate: { $gte: '2026-12-01', $lte: '2026-12-11' },
      farmer_id: { $ne: null },
    });
    expect(Farmer.find).toHaveBeenCalledWith({
      cooperativeId: COOPERATIVE_ID,
      isActive: true,
      phone: { $exists: true, $nin: [null, ''] },
      _id: { $in: [FARMER_A, FARMER_B] },
    });
    expect(result).toMatchObject({ total: 2, queued: 2, failed: 0 });
    expect(smsService.queueSMS).toHaveBeenCalledTimes(2);
  });

  it('returns readable recipient details and per-farmer queue outcomes for partial failures', async () => {
    smsService.queueSMS
      .mockResolvedValueOnce({ jobId: 'sms-job-1', queued: true })
      .mockRejectedValueOnce(new Error('Queue unavailable'));

    const result = await notificationService.sendBroadcast({
      message: 'Cooperative notice',
      cooperativeId: COOPERATIVE_ID,
      adminId: ADMIN_ID,
    });

    expect(result).toMatchObject({ total: 2, queued: 1, failed: 1 });
    expect(result.details).toEqual([
      { name: 'Farmer A', farmerCode: 'F001', phone: '0712345678', status: 'queued' },
      { name: 'Farmer B', farmerCode: 'F002', phone: '0723456789', status: 'failed', error: 'Queue unavailable' },
    ]);
    expect(result.details.some((detail) => Object.prototype.hasOwnProperty.call(detail, 'farmerId'))).toBe(false);
  });

  it('does not broadcast when no completed milk deliveries exist this month', async () => {
    Transaction.distinct.mockResolvedValue([]);
    Farmer.find.mockReturnValue(farmerQuery([]));

    await expect(notificationService.sendBroadcast({
      message: 'Milk supplier notice',
      cooperativeId: COOPERATIVE_ID,
      adminId: ADMIN_ID,
      audience: 'milk_deliverers_this_month',
    })).rejects.toThrow('No active milk-delivering farmers this month with phone numbers found');

    expect(smsService.queueSMS).not.toHaveBeenCalled();
  });

  it('rejects unsupported audience values', async () => {
    await expect(notificationService.sendBroadcast({
      message: 'Cooperative notice',
      cooperativeId: COOPERATIVE_ID,
      adminId: ADMIN_ID,
      audience: 'everyone_except_someone',
    })).rejects.toThrow('Invalid broadcast audience');

    expect(Farmer.find).not.toHaveBeenCalled();
    expect(Transaction.distinct).not.toHaveBeenCalled();
  });
});
