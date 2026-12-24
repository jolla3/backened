jest.mock('../models/cooperative', () => ({
  findById: jest.fn(),
}));
jest.mock('../services/cooperativeSmsMigration', () => ({
  ensureCooperativeSmsDefaults: jest.fn().mockResolvedValue({ alreadyApplied: true }),
}));
jest.mock('../models/OutboundSms', () => {
  const OutboundSmsMock = jest.fn(function OutboundSmsMock(doc) {
    Object.assign(this, doc);
    this._id = 'job-new';
    this.save = jest.fn().mockResolvedValue(undefined);
  });
  OutboundSmsMock.findOne = jest.fn();
  OutboundSmsMock.findOneAndUpdate = jest.fn();
  OutboundSmsMock.updateMany = jest.fn();
  OutboundSmsMock.aggregate = jest.fn();
  return OutboundSmsMock;
});
jest.mock('../models/SmsGateway', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findById: jest.fn(),
}));
jest.mock('../models/device', () => ({
  findOne: jest.fn(),
}));
jest.mock('../models/counter', () => ({
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../models/SmsUsageLedger', () => ({
  aggregate: jest.fn(),
}));
jest.mock('../models/SmsProviderAccount', () => ({
  findOne: jest.fn(),
}));
jest.mock('../models/SmsBalanceSnapshot', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
}));
jest.mock('../models/SmsRateVersion', () => ({
  findOne: jest.fn(),
}));

const Cooperative = require('../models/cooperative');
const OutboundSms = require('../models/OutboundSms');
const SmsGateway = require('../models/SmsGateway');
const Device = require('../models/device');
const Counter = require('../models/counter');
const SmsUsageLedger = require('../models/SmsUsageLedger');

const smsService = require('../services/smsService');
const gatewayService = require('../services/gatewayService');
const accountingService = require('../services/accountingService');

const COOP_ID = '64d000000000000000000001';
const OTHER_COOP_ID = '64d000000000000000000009';
const GATEWAY_ID = 'gateway-1';

const chain = (value, { lean = false } = {}) => {
  const promise = Promise.resolve(value);
  const obj = {
    select: jest.fn(() => obj),
    session: jest.fn(() => obj),
    sort: jest.fn(() => obj),
    limit: jest.fn(() => obj),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  if (lean) obj.lean = jest.fn(() => promise);
  return obj;
};

describe('Batch 6 SMS and gateway hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('scopes SMS idempotency lookups to the cooperative', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_ID, smsEnabled: true }, { lean: true }));
    OutboundSms.findOne.mockReturnValue(chain({ _id: 'job-existing' }, { lean: true }));

    const result = await smsService.queueSMS({
      to: '0712345678',
      message: 'Hello',
      cooperativeId: COOP_ID,
      idempotencyKey: 'receipt-1',
    });

    expect(OutboundSms.findOne).toHaveBeenCalledWith({
      cooperativeId: COOP_ID,
      idempotencyKey: 'receipt-1',
    });
    expect(result).toMatchObject({ jobId: 'job-existing', duplicate: true });
    expect(OutboundSms.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('allows SMS for legacy cooperatives when the SMS flag is absent', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_ID, name: 'Legacy Coop' }, { lean: true }));
    OutboundSms.findOne.mockReturnValue(chain(null, { lean: true }));

    const result = await smsService.queueSMS({
      to: '0712345678',
      message: 'Hello',
      cooperativeId: COOP_ID,
      idempotencyKey: 'legacy-receipt-1',
    });

    expect(result).toMatchObject({ jobId: 'job-new', queued: true, duplicate: false });
    expect(OutboundSms.findOne).toHaveBeenCalledWith({
      cooperativeId: COOP_ID,
      idempotencyKey: 'legacy-receipt-1',
    });
  });

  it('refuses to queue SMS for a cooperative with the capability disabled', async () => {
    Cooperative.findById.mockReturnValue(
      chain({ _id: COOP_ID, smsEnabled: false }, { lean: true })
    );

    await expect(
      smsService.queueSMS({
        to: '0712345678',
        message: 'Hello',
        cooperativeId: COOP_ID,
        idempotencyKey: 'receipt-2',
      })
    ).rejects.toMatchObject({ code: 'SMS_DISABLED' });
    expect(OutboundSms.findOne).not.toHaveBeenCalled();
  });

  it('queues a real job with the cooperative scope for a new idempotency key', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_ID, smsEnabled: true }, { lean: true }));
    OutboundSms.findOne.mockReturnValue(chain(null, { lean: true }));

    const result = await smsService.queueSMS({
      to: '0712345678',
      message: 'Hello',
      cooperativeId: COOP_ID,
      idempotencyKey: 'receipt-3',
    });

    expect(result).toMatchObject({ jobId: 'job-new', duplicate: false });
    expect(OutboundSms).toHaveBeenCalledWith(
      expect.objectContaining({
        cooperativeId: COOP_ID,
        idempotencyKey: 'receipt-3',
        status: 'queued',
      })
    );
  });

  it('binds the cooperative, duplicate check and outbox save to an optional transaction session', async () => {
    const session = { id: 'batch-session' };
    const cooperativeQuery = chain({ _id: COOP_ID, smsEnabled: true }, { lean: true });
    const outboundQuery = chain(null, { lean: true });
    Cooperative.findById.mockReturnValue(cooperativeQuery);
    OutboundSms.findOne.mockReturnValue(outboundQuery);

    const result = await smsService.queueSMS({
      to: '0712345678',
      message: 'Cumulative batch SMS',
      cooperativeId: COOP_ID,
      idempotencyKey: 'batch-receipt-1',
      session,
    });

    expect(result).toMatchObject({ jobId: 'job-new', queued: true, duplicate: false });
    expect(cooperativeQuery.session).toHaveBeenCalledWith(session);
    expect(outboundQuery.session).toHaveBeenCalledWith(session);
    expect(OutboundSms.mock.instances[0].save).toHaveBeenCalledWith({ session });
  });

  it('only retries definitive failures and never provider-unknown jobs', async () => {
    OutboundSms.findOneAndUpdate.mockResolvedValue(null);
    OutboundSms.findOne.mockReturnValue(
      chain({ _id: 'job-1', status: 'unknown', cooperativeId: COOP_ID }, { lean: true })
    );

    await expect(smsService.retryFailedJob('job-1', COOP_ID)).rejects.toThrow(
      /outcome is unknown/i
    );
    expect(OutboundSms.findOne).toHaveBeenCalledWith({
      _id: 'job-1',
      cooperativeId: COOP_ID,
    });
  });

  it('retries a failed job scoped to the cooperative', async () => {
    OutboundSms.findOneAndUpdate.mockResolvedValue({ _id: 'job-2', status: 'queued' });

    const job = await smsService.retryFailedJob('job-2', COOP_ID);

    const [filter, update] = OutboundSms.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({
      _id: 'job-2',
      cooperativeId: COOP_ID,
      status: 'failed',
    });
    expect(update.$set).toMatchObject({ status: 'queued', retryCount: 0 });
    expect(job.status).toBe('queued');
  });

  it('never retries an SMS retained for a purged milk transaction', async () => {
    OutboundSms.findOneAndUpdate.mockResolvedValue(null);
    OutboundSms.findOne.mockReturnValue(chain({
      _id: 'job-purged', status: 'failed', cooperativeId: COOP_ID,
      metadata: { purgeDisposition: { transactionId: 'tx-1', disposition: 'retained_historical' } },
    }, { lean: true }));

    await expect(smsService.retryFailedJob('job-purged', COOP_ID))
      .rejects.toThrow(/retained as historical evidence/i);
    const [filter] = OutboundSms.findOneAndUpdate.mock.calls[0];
    expect(filter['metadata.purgeDisposition']).toEqual({ $exists: false });
  });

  it('excludes purged historical SMS jobs from automatic low-credit recovery', async () => {
    OutboundSms.updateMany.mockResolvedValue({ modifiedCount: 0 });

    await smsService.recoverLowCreditJobs();

    const [filter] = OutboundSms.updateMany.mock.calls[0];
    expect(filter['metadata.purgeDisposition']).toEqual({ $exists: false });
  });

  it('worker claims queued jobs only, so a cancelled purge-history job cannot be sent', async () => {
    OutboundSms.findOneAndUpdate.mockResolvedValue(null);

    const jobs = await smsService.claimJobsForWorker(5);

    expect(jobs).toEqual([]);
    const [filter] = OutboundSms.findOneAndUpdate.mock.calls[0];
    expect(filter.status).toBe('queued');
  });

  it('defers a claimed job without consuming a retry', async () => {
    OutboundSms.findOneAndUpdate.mockResolvedValue({ _id: 'job-3', status: 'queued' });

    await smsService.deferJob('job-3', 1000, 'rate limited');

    const [filter, update] = OutboundSms.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'job-3', status: 'processing' });
    expect(update.$set).toMatchObject({ status: 'queued', processingStartedAt: null });
    expect(update.$inc).toBeUndefined();
  });

  it('revocation marks in-flight jobs unknown instead of replaying them', async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    SmsGateway.findOne.mockResolvedValue({
      _id: 'gateway-object-1',
      gatewayId: GATEWAY_ID,
      status: 'online',
      save,
    });
    OutboundSms.updateMany.mockResolvedValue({ modifiedCount: 1 });

    await gatewayService.revokeGatewayForDevice('device-1');

    const [, update] = OutboundSms.updateMany.mock.calls[0];
    expect(update.$set.status).toBe('unknown');
    expect(update.$set.gatewayId).toBeUndefined();
    expect(save).toHaveBeenCalled();
  });

  it('rotation is cooperative-scoped and stores only the staged hash', async () => {
    SmsGateway.findOne.mockResolvedValue({
      gatewayId: GATEWAY_ID,
      cooperativeId: COOP_ID,
      status: 'online',
      secretVersion: 1,
    });
    SmsGateway.findOneAndUpdate.mockResolvedValue({
      gatewayId: GATEWAY_ID,
      stagedSecretVersion: 2,
    });

    const result = await gatewayService.rotateToken(
      GATEWAY_ID,
      { userId: 'admin-1', ip: '127.0.0.1' },
      COOP_ID
    );

    expect(SmsGateway.findOne).toHaveBeenCalledWith({
      gatewayId: GATEWAY_ID,
      cooperativeId: COOP_ID,
    });
    const [filter, update] = SmsGateway.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ gatewayId: GATEWAY_ID, cooperativeId: COOP_ID });
    expect(update.$set.stagedPlainSecret).toBeUndefined();
    expect(update.$set.stagedSecretToken).toMatch(/^[a-f0-9]{64}$/);
    expect(result.secretToken).toMatch(/^[a-f0-9]{64}$/);
    expect(result.version).toBe(2);
  });

  it('provisioning returns a one-time secret without persisting plaintext', async () => {
    Device.findOne.mockResolvedValue({
      _id: 'device-object-1',
      uuid: 'device-1',
      cooperativeId: COOP_ID,
      approved: true,
      revoked: false,
    });
    SmsGateway.findOne.mockResolvedValue({
      _id: 'gateway-object-1',
      gatewayId: GATEWAY_ID,
      cooperativeId: COOP_ID,
      provisionState: 'secret_issued',
      secretRetrievedAt: null,
      secretVersion: 1,
    });
    SmsGateway.findOneAndUpdate.mockResolvedValue({
      _id: 'gateway-object-1',
      gatewayId: GATEWAY_ID,
      provisionState: 'secret_issued',
      secretVersion: 1,
    });

    const result = await gatewayService.prepareProvision('device-1', COOP_ID);

    expect(result.secret).toMatch(/^[a-f0-9]{64}$/);
    const update = SmsGateway.findOneAndUpdate.mock.calls[0][1];
    expect(update.$set.secretToken).toMatch(/^[a-f0-9]{64}$/);
    expect(update.$set.plainSecret).toBeUndefined();
  });

  it('uses Africa/Nairobi day boundaries for SMS accounting queries', async () => {
    OutboundSms.aggregate.mockResolvedValue([]);
    SmsUsageLedger.aggregate.mockResolvedValue([]);

    await accountingService.getUsageTimeline('2026-12-01', '2026-12-10');

    const outboundPipeline = OutboundSms.aggregate.mock.calls[0][0];
    expect(outboundPipeline[0].$match.createdAt.$gte.toISOString()).toBe(
      '2026-11-30T21:00:00.000Z'
    );
    expect(outboundPipeline[0].$match.createdAt.$lt.toISOString()).toBe(
      '2026-12-10T21:00:00.000Z'
    );
    expect(outboundPipeline[1].$group._id.$dateToString.timezone).toBe('Africa/Nairobi');

    const ledgerPipeline = SmsUsageLedger.aggregate.mock.calls[0][0];
    expect(ledgerPipeline[1].$group._id.$dateToString.timezone).toBe('Africa/Nairobi');
  });

  it('consumes a shared send slot atomically', async () => {
    Counter.findOneAndUpdate.mockResolvedValue({ _id: 'sms_rate:1', sequence: 1 });

    const allowed = await smsService.acquireSendSlot(1);

    expect(allowed).toBe(true);
    const [filter, update, options] = Counter.findOneAndUpdate.mock.calls[0];
    expect(filter._id).toMatch(/^sms_rate:\d+$/);
    expect(update.$inc).toEqual({ sequence: 1 });
    expect(options.upsert).toBe(true);
  });

  it('no longer stores plaintext gateway secrets in the schema', () => {
    const ActualGateway = jest.requireActual('../models/SmsGateway');
    expect(ActualGateway.schema.paths.plainSecret).toBeUndefined();
    expect(ActualGateway.schema.paths.stagedPlainSecret).toBeUndefined();
    expect(ActualGateway.schema.paths.secretToken).toBeDefined();

    const ActualCoop = jest.requireActual('../models/cooperative');
    expect(ActualCoop.schema.paths.smsEnabled).toBeDefined();
    expect(ActualCoop.schema.paths.smsEnabled.defaultValue).toBe(true);
  });
});
