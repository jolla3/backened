jest.mock('../models/transaction', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  aggregate: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn(), findById: jest.fn(), find: jest.fn() }));
jest.mock('../models/porter', () => ({ findOne: jest.fn(), updateOne: jest.fn() }));
jest.mock('../models/inventory', () => ({ findOne: jest.fn(), findOneAndUpdate: jest.fn() }));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/ledger', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/rateVersion', () => ({ findOne: jest.fn() }));
jest.mock('../models/counter', () => ({ findOneAndUpdate: jest.fn() }));
jest.mock('../models/zone', () => ({ findOne: jest.fn() }));
jest.mock('../models/OutboundSms', () => ({}));
jest.mock('../models/SmsGateway', () => ({}));
jest.mock('../models/counter', () => ({ findOneAndUpdate: jest.fn() }));
jest.mock('../services/qrService', () => ({
  generateHMAC: jest.fn(() => 'sig'),
  generateQRForTransaction: jest.fn(),
  generateQRUrl: jest.fn((n) => `https://example.invalid/${n}`),
}));
jest.mock('../services/smsService', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/cooperativeSmsMigration', () => ({ ensureCooperativeSmsDefaults: jest.fn() }));
jest.mock('../services/cumulativeMilkService', () => ({
  getCumulativeMilkForMonth: jest.fn(),
}));
jest.mock('../services/posService', () => ({}));
jest.mock('../services/deviceService', () => ({}));
jest.mock('../services/transactionService', () => {
  const actual = jest.requireActual('../services/transactionService');
  return {
    ...actual,
    getActiveRateVersion: jest.fn(async () => ({ rate: 50, rate_version_id: 'rv-1' })),
  };
});
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/receiptNumberGenerator', () => ({ generateReceiptNum: jest.fn(async () => 'RCPT-1') }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/purgedTransactionGuard', () => ({
  assertNotPurgedIdempotencyKey: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../validators/posValidator', () => ({
  milkTransactionSchema: { validate: jest.fn((v) => ({ value: v })) },
  farmerCodeSchema: { validate: jest.fn((v) => ({ value: v })) },
}));

const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const smsService = require('../services/smsService');
const { getCumulativeMilkForMonth } = require('../services/cumulativeMilkService');
const { reconcileDeltas } = require('../services/syncService');
const { attachSmsStatusToSyncResults } = require('../services/transactionService');
const { updateFarmerBalance } = require('../utils/ledgerUtils');

const COOP = { _id: 'coop-1', name: 'Meru Dairy Cooperative', allowNegativeBalances: false };
const FARMER = {
  _id: 'farmer-1',
  cooperativeId: 'coop-1',
  farmer_code: 'F-100',
  name: 'Jane Farmer',
  phone: '0700000000',
  currentBalance: 100,
};

const chain = (value, lean = false) => {
  const promise = Promise.resolve(value);
  const obj = {
    session: jest.fn(() => obj),
    sort: jest.fn(() => obj),
    select: jest.fn(() => obj),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  if (lean) obj.lean = jest.fn(() => promise);
  return obj;
};

const session = { inTransaction: () => true, endSession: jest.fn() };
let stored = null;
let smsJobs = new Map();

const applySet = (target, set) => {
  for (const [key, value] of Object.entries(set || {})) {
    const parts = key.split('.');
    let node = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!node[parts[i]] || typeof node[parts[i]] !== 'object') node[parts[i]] = {};
      node = node[parts[i]];
    }
    node[parts[parts.length - 1]] = value;
  }
};

beforeEach(() => {
  jest.clearAllMocks();
  stored = null;
  smsJobs = new Map();
  Cooperative.findById.mockReturnValue(chain(COOP, true));
  Farmer.findOne.mockReturnValue(chain(FARMER));
  Farmer.findById.mockReturnValue({
    lean: jest.fn(async () => FARMER),
  });
  Ledger.create.mockResolvedValue([{ _id: 'ledger-1' }]);
  updateFarmerBalance.mockResolvedValue({ _id: 'farmer-1' });
  getCumulativeMilkForMonth.mockResolvedValue({ litres: 25 });
  Transaction.findOne.mockImplementation(() => chain(stored));
  Transaction.create.mockImplementation(async ([doc]) => {
    stored = { _id: 'tx-1', ...doc };
    return [stored];
  });
  Transaction.updateOne.mockImplementation(async (filter, update) => {
    if (!stored) return {};
    if (filter['sms_receipt_intent.status'] && stored.sms_receipt_intent?.status !== filter['sms_receipt_intent.status']) {
      return {};
    }
    applySet(stored, update.$set);
    return {};
  });
  smsService.sendSMS.mockImplementation(async ({ idempotencyKey, to, message, ...rest }) => {
    if (smsJobs.has(idempotencyKey)) {
      return { queued: true, jobId: smsJobs.get(idempotencyKey).jobId, duplicate: true };
    }
    const job = { jobId: `job-${smsJobs.size + 1}`, to, message };
    smsJobs.set(idempotencyKey, job);
    return { queued: true, jobId: job.jobId, duplicate: false };
  });
});

const batch = () => [{
  idempotency_key: 'milk-key-1',
  receipt_num: 'MKR-001',
  farmer_id: 'farmer-1',
  litres: 10,
  collectionTime: '2026-12-22T21:30:00.000Z',
  collectionDate: '2026-12-23',
  collectionShift: 'AM',
  rate_snapshot: 45,
}];

const canonicalContract = (data) => ({
  receiptNum: data.receiptNum,
  farmerName: data.farmer_name,
  farmerCode: data.farmer_code,
  cooperativeName: data.cooperative_name,
  litres: data.litres,
  rate: data.rate,
  payout: data.payout,
  newBalance: data.newBalance,
  printable: data.printable,
  copies: data.copies,
  document: data.document,
  receipt: {
    receiptNum: data.receipt.receiptNum,
    printable: data.receipt.printable,
    copies: data.receipt.copies,
    document: data.receipt.document,
  },
});

describe('Canonical /sync/batch milk acceptance and SMS crash recovery', () => {
  it('first acceptance and duplicate replay return equivalent canonical receipt contracts', async () => {
    const first = await reconcileDeltas(batch(), 'coop-1', session, { actorId: 'user-1' });
    expect(first.conflicts).toEqual([]);
    expect(first.results[0].status).toBe('success');
    const firstContract = canonicalContract(first.results[0].data);
    expect(firstContract).toMatchObject({
      receiptNum: expect.any(String),
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      litres: 10,
      rate: 50,
      payout: 500,
      newBalance: 600,
    });
    expect(firstContract.receipt.document).toMatchObject({
      schemaVersion: 'dairyhub.receipt/v1',
      receiptType: 'milk_collection',
      rate: 50,
      payout: 500,
      walletBalance: 600,
    });
    expect(firstContract.receipt.copies.original).toContain(firstContract.receiptNum);
    expect(firstContract.receipt.copies.reprint).toContain('COPY: REPRINT');
    expect(stored.receiptSnapshot.schemaVersion).toBe('dairyhub.receipt/v1');
    expect(stored.sms_receipt_intent.status).toBe('pending');
    expect(stored.sms_receipt_intent.idempotency_key).toBe('milk_receipt:tx-1');

    await attachSmsStatusToSyncResults(first.results);
    expect(first.results[0].smsQueueStatus).toBe('queued');
    expect(first.results[0].smsJobId).toBe('job-1');
    expect(smsJobs.size).toBe(1);
    expect(stored.sms_receipt_intent.status).toBe('queued');

    const replay = await reconcileDeltas(batch(), 'coop-1', session, { actorId: 'user-1' });
    expect(replay.results[0].status).toBe('duplicate');
    expect(canonicalContract(replay.results[0].data)).toEqual(firstContract);

    await attachSmsStatusToSyncResults(replay.results);
    expect(replay.results[0].smsQueueStatus).toBe('not_duplicated');
    expect(smsJobs.size).toBe(1);
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
    const sent = smsService.sendSMS.mock.calls[0][0];
    expect(sent.idempotencyKey).toBe('milk_receipt:tx-1');
    expect(sent.message).toMatch(/Milk 10\.00L/);
    expect(sent.message).not.toMatch(/sync|retry|outbox|queue/i);
  });

  it('recovers an SMS intent after commit-before-queue crash and after queue-before-state crash without duplicate SMS', async () => {
    const accepted = await reconcileDeltas(batch(), 'coop-1', session, { actorId: 'user-1' });
    // Crash before queueing: transaction and pending intent committed, no SMS job.
    expect(accepted.results[0].status).toBe('success');
    expect(stored.sms_receipt_intent.status).toBe('pending');
    expect(smsJobs.size).toBe(0);

    // Duplicate replay recovers the pending intent.
    const replay1 = await reconcileDeltas(batch(), 'coop-1', session, { actorId: 'user-1' });
    expect(replay1.results[0].status).toBe('duplicate');
    await attachSmsStatusToSyncResults(replay1.results);
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
    expect(replay1.results[0].smsQueueStatus).toBe('queued');
    expect(smsJobs.size).toBe(1);
    expect(stored.sms_receipt_intent.status).toBe('queued');

    // Simulate crash after OutboundSms queue write but before intent status update.
    stored.sms_receipt_intent.status = 'pending';
    const replay2 = await reconcileDeltas(batch(), 'coop-1', session, { actorId: 'user-1' });
    await attachSmsStatusToSyncResults(replay2.results);
    expect(smsService.sendSMS).toHaveBeenCalledTimes(2);
    expect(smsJobs.size).toBe(1); // deterministic OutboundSms key prevented a second farmer SMS
    expect(replay2.results[0].smsQueueStatus).toBe('queued');
    expect(stored.sms_receipt_intent.status).toBe('queued');

    const replay3 = await reconcileDeltas(batch(), 'coop-1', session, { actorId: 'user-1' });
    await attachSmsStatusToSyncResults(replay3.results);
    expect(smsService.sendSMS).toHaveBeenCalledTimes(2);
    expect(replay3.results[0].smsQueueStatus).toBe('not_duplicated');
    expect(smsJobs.size).toBe(1);
  });
});
