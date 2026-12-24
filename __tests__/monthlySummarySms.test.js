jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../services/cooperativeSmsMigration', () => ({
  ensureCooperativeSmsDefaults: jest.fn().mockResolvedValue({ alreadyApplied: true }),
}));
jest.mock('../models/OutboundSms', () => {
  const OutboundSmsMock = jest.fn(function OutboundSmsMock(document) {
    Object.assign(this, document);
    this._id = 'monthly-job-1';
    this.save = jest.fn().mockResolvedValue(undefined);
  });
  OutboundSmsMock.findOne = jest.fn();
  return OutboundSmsMock;
});
jest.mock('../utils/phoneUtils', () => ({ normalizePhone: jest.fn((phone) => phone) }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const Cooperative = require('../models/cooperative');
const OutboundSms = require('../models/OutboundSms');
const smsService = require('../services/smsService');

const COOPERATIVE_ID = 'coop-1';
const FARMER_ID = 'farmer-1';
const IDEMPOTENCY_KEY = 'monthly_summary:coop-1:farmer-1:2026-11';

beforeEach(() => {
  jest.clearAllMocks();
  const cooperativeQuery = {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue({ _id: COOPERATIVE_ID, smsEnabled: true }),
  };
  Cooperative.findById.mockReturnValue(cooperativeQuery);
  OutboundSms.findOne.mockResolvedValue(null);
});

describe('sendMonthlyMilkSummary', () => {
  it('queues a readable period-labelled summary with two-decimal figures and idempotency', async () => {
    const result = await smsService.sendMonthlyMilkSummary(
      '0712345678',
      'Mary Wanjiku',
      20.567,
      1000.5,
      55.25,
      COOPERATIVE_ID,
      {
        farmerId: FARMER_ID,
        period: '2026-11',
        idempotencyKey: IDEMPOTENCY_KEY,
        metadata: { notificationType: 'monthly_summary', period: '2026-11', adminId: 'admin-1' },
      }
    );

    expect(result).toMatchObject({ jobId: 'monthly-job-1', queued: true, duplicate: false });
    expect(OutboundSms.findOne).toHaveBeenCalledWith({
      cooperativeId: COOPERATIVE_ID,
      idempotencyKey: IDEMPOTENCY_KEY,
    });

    const queuedJob = OutboundSms.mock.instances[0];
    expect(queuedJob.message).toBe(
      'Hello Mary Wanjiku, your Nov 2026 milk summary: 20.57 L delivered. Payout KES 1000.50; deductions KES 55.25; net KES 945.25. Thank you.'
    );
    expect(queuedJob).toMatchObject({
      farmerId: FARMER_ID,
      idempotencyKey: IDEMPOTENCY_KEY,
      metadata: { notificationType: 'monthly_summary', period: '2026-11', adminId: 'admin-1' },
      type: 'monthly_summary',
    });
  });
});
