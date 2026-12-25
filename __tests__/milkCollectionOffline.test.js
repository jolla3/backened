jest.mock('../models/transaction', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/farmer', () => ({ findOne: jest.fn(), findById: jest.fn() }));
jest.mock('../models/porter', () => ({ findOne: jest.fn(), updateOne: jest.fn() }));
jest.mock('../models/rateVersion', () => ({ findOne: jest.fn() }));
jest.mock('../models/counter', () => ({ findOneAndUpdate: jest.fn() }));
jest.mock('../models/ledger', () => ({ findOne: jest.fn(), create: jest.fn() }));
jest.mock('../models/zone', () => ({ findOne: jest.fn() }));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../services/receiptService', () => ({}));
jest.mock('../services/qrService', () => ({
  generateHMAC: jest.fn(),
  generateQRForTransaction: jest.fn(),
  generateQRUrl: jest.fn(),
}));
jest.mock('../services/smsService', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/cumulativeMilkService', () => ({
  getCumulativeMilkForMonth: jest.fn(),
}));
jest.mock('../utils/receiptNumberGenerator', () => ({ generateReceiptNum: jest.fn() }));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/purgedTransactionGuard', () => ({
  assertNotPurgedIdempotencyKey: jest.fn().mockResolvedValue(undefined),
}));

const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const RateVersion = require('../models/rateVersion');
const Counter = require('../models/counter');
const Ledger = require('../models/ledger');
const Cooperative = require('../models/cooperative');
const qrService = require('../services/qrService');
const smsService = require('../services/smsService');
const { getCumulativeMilkForMonth } = require('../services/cumulativeMilkService');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const transactionService = require('../services/transactionService');

const COOP_ID = '64b000000000000000000001';
const FARMER_ID = '64b000000000000000000002';
const TX_ID = new mongoose.Types.ObjectId('64b000000000000000000003');
const RATE_ID = new mongoose.Types.ObjectId('64b000000000000000000004');
const PORTER_ID = '64b000000000000000000005';

const chain = (value, { lean = false } = {}) => {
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

const farmer = {
  _id: FARMER_ID,
  cooperativeId: COOP_ID,
  name: 'Jane Farmer',
  farmer_code: 'F-100',
  phone: '0700000000',
  zoneId: null,
  zoneName: '',
  currentBalance: 100,
};

const baseInput = (overrides = {}) => ({
  farmer_code: 'F-100',
  farmer_id: FARMER_ID,
  litres: 10,
  porter_id: PORTER_ID,
  device_id: 'device-1',
  branch_id: 'branch-1',
  device_seq_num: 1,
  timestamp_local: new Date('2026-12-22T21:30:00.000Z'),
  cooperativeId: COOP_ID,
  userId: 'user-1',
  clientIdempotencyKey: 'milk-key-1',
  ...overrides,
});

describe('Offline milk collection acceptance, metadata and SMS ownership', () => {
  let session;
  let events;

  beforeEach(() => {
    jest.clearAllMocks();
    events = [];
    session = {
      startTransaction: jest.fn(() => events.push('begin')),
      commitTransaction: jest.fn(async () => events.push('commit')),
      abortTransaction: jest.fn(async () => events.push('abort')),
      endSession: jest.fn(() => events.push('end')),
      inTransaction: jest.fn(() => true),
    };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    Transaction.findOne.mockReturnValue(chain(null));
    Transaction.find.mockReturnValue({
      select: jest.fn().mockResolvedValue([]),
    });
    Transaction.create.mockImplementation(async ([doc]) => {
      events.push('create');
      return [{ _id: TX_ID, ...doc }];
    });
    RateVersion.findOne.mockReturnValue(chain({
      _id: RATE_ID,
      rate: 50,
      effective_date: new Date('2026-12-01T00:00:00.000Z'),
    }, { lean: true }));
    Counter.findOneAndUpdate.mockResolvedValue({ sequence: 1 });
    Cooperative.findById.mockReturnValue(chain({
      _id: COOP_ID,
      name: 'Meru Dairy Cooperative',
    }, { lean: true }));
    Farmer.findOne.mockReturnValue(chain(farmer));
    Farmer.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ ...farmer, name: 'Jane Farmer Updated' }),
    });
    Porter.findOne.mockReturnValue(chain({ _id: PORTER_ID }));
    Porter.updateOne.mockResolvedValue({});
    Ledger.findOne.mockReturnValue(chain({ runningBalance: 100 }, { lean: true }));
    Ledger.create.mockImplementation(async ([doc]) => {
      events.push('ledger');
      return [{ _id: 'ledger-1', ...doc }];
    });
    qrService.generateHMAC.mockReturnValue('signature');
    qrService.generateQRForTransaction.mockResolvedValue({ qrImage: null });
    qrService.generateQRUrl.mockImplementation((receiptNum) => `https://example.invalid/verify/${receiptNum}`);
    generateReceiptNum.mockResolvedValue('MILK-RCPT-1');
    updateFarmerBalance.mockResolvedValue(farmer);
    getCumulativeMilkForMonth.mockResolvedValue({ litres: 25 });
    smsService.sendSMS.mockImplementation(async () => {
      events.push('sms');
      return { queued: true, jobId: 'job-1', duplicate: false };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts matching Nairobi collection metadata, uses the server rate, and queues SMS after commit', async () => {
    const result = await transactionService.recordMilkTransaction(baseInput({
      clientId: 'client-uuid-1',
      collectionTime: '2026-12-22T21:30:00.000Z', // 2026-12-23 00:30 in Africa/Nairobi
      collectionDate: '2026-12-23',
      collectionShift: 'AM',
      rateSnapshot: 45,
      rateVersionId: 'client-rate-version-id',
    }));

    const created = Transaction.create.mock.calls[0][0][0];
    expect(created).toMatchObject({
      type: 'milk',
      litres: 10,
      payout: 500,
      collectionDate: '2026-12-23',
      collectionShift: 'AM',
      clientRateSnapshot: 45,
      clientRateVersionId: 'client-rate-version-id',
      clientId: 'client-uuid-1',
      rate_version_id: RATE_ID,
    });
    expect(created.timestamp_local.toISOString()).toBe('2026-12-22T21:30:00.000Z');

    const rateFilter = RateVersion.findOne.mock.calls[0][0];
    expect(rateFilter).toMatchObject({ cooperativeId: COOP_ID, type: 'milk' });
    expect(rateFilter.effective_date.$lte.toISOString()).toBe('2026-12-22T21:00:00.000Z');

    expect(result.transaction).toMatchObject({ collectionDate: '2026-12-23', collectionShift: 'AM' });
    expect(result.duplicate).toBe(false);
    expect(result.smsQueueStatus).toBe('queued');
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(events.indexOf('create')).toBeLessThan(events.indexOf('commit'));
    expect(events.indexOf('commit')).toBeLessThan(events.indexOf('sms'));
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
    expect(smsService.sendSMS).toHaveBeenCalledWith(expect.objectContaining({
      to: farmer.phone,
      type: 'milk_receipt',
      idempotencyKey: `milk_receipt:${TX_ID}`,
      metadata: expect.objectContaining({
        transactionId: String(TX_ID),
        receiptNumber: 'MILK-RCPT-1',
        litres: 10,
        payout: 500,
      }),
    }));
  });

  it('rejects collectionDate or collectionShift metadata that disagrees with collectionTime', async () => {
    await expect(
      transactionService.recordMilkTransaction(baseInput({
        collectionTime: '2026-12-22T21:30:00.000Z',
        collectionDate: '2026-12-22',
        collectionShift: 'AM',
      }))
    ).rejects.toThrow(/collectionDate does not match collectionTime/i);

    expect(session.abortTransaction).toHaveBeenCalled();
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Ledger.create).not.toHaveBeenCalled();
    expect(smsService.sendSMS).not.toHaveBeenCalled();
  });

  it('rejects shift and rate snapshot metadata that cannot be trusted', async () => {
    await expect(
      transactionService.recordMilkTransaction(baseInput({
        collectionTime: '2026-12-22T21:30:00.000Z',
        collectionShift: 'PM',
      }))
    ).rejects.toThrow(/collectionShift does not match collectionTime/i);

    await expect(
      transactionService.recordMilkTransaction(baseInput({
        collectionDate: '2026-02-30',
      }))
    ).rejects.toThrow(/Invalid collectionDate/i);

    await expect(
      transactionService.recordMilkTransaction(baseInput({
        collectionTime: '2026-12-22T09:00:00.000Z',
        rateSnapshot: -1,
      }))
    ).rejects.toThrow(/Invalid rateSnapshot/i);

    expect(Transaction.create).not.toHaveBeenCalled();
    expect(smsService.sendSMS).not.toHaveBeenCalled();
  });

  it('returns the original accepted receipt for a duplicate idempotency key without SMS', async () => {
    const existing = {
      _id: TX_ID,
      receipt_num: 'MILK-ORIGINAL',
      payout: 500,
      litres: 10,
      collectionDate: '2026-12-23',
      collectionShift: 'AM',
      timestamp_server: new Date('2026-12-22T21:31:00.000Z'),
      wallet_balance_before: 100,
      wallet_balance_after: 600,
      server_seq_num: 'SEQ-1',
    };
    Transaction.findOne.mockReturnValue(chain(existing));
    Farmer.findOne.mockReturnValue(chain(farmer, { lean: true }));

    const result = await transactionService.recordMilkTransaction(baseInput());

    expect(result.duplicate).toBe(true);
    expect(result.receiptNum).toBe('MILK-ORIGINAL');
    expect(result.smsQueueStatus).toBe('not_duplicated');
    expect(result.receipt.printable).toContain('MILK-ORIGINAL');
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(Ledger.create).not.toHaveBeenCalled();
    expect(smsService.sendSMS).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalled();
  });

  it('recovers a pending receipt SMS intent on direct /pos/milk duplicate replay without duplicating farmer SMS', async () => {
    const canonicalSnapshot = {
      schemaVersion: 'dairyhub.receipt/v1',
      receiptNumber: 'MILK-CANONICAL-1',
      rate: 50,
      payout: 500,
      walletBalance: 600,
      printable: 'CANONICAL ORIGINAL MILK-CANONICAL-1',
      copies: {
        original: 'CANONICAL ORIGINAL MILK-CANONICAL-1',
        reprint: 'CANONICAL REPRINT MILK-CANONICAL-1',
      },
      document: {
        schemaVersion: 'dairyhub.receipt/v1',
        receiptNumber: 'MILK-CANONICAL-1',
        rate: 50,
        payout: 500,
        walletBalance: 600,
      },
      sms: 'Dear Jane, milk 10.00L accepted. Receipt MILK-CANONICAL-1.',
      cumulativeMilk: 25,
    };
    const existing = {
      _id: TX_ID,
      type: 'milk',
      cooperativeId: COOP_ID,
      farmer_id: FARMER_ID,
      receipt_num: 'MILK-CANONICAL-1',
      payout: 500,
      litres: 10,
      rate: 50,
      collectionDate: '2026-12-23',
      collectionShift: 'AM',
      timestamp_local: new Date('2026-12-22T21:30:00.000Z'),
      timestamp_server: new Date('2026-12-22T21:30:05.000Z'),
      wallet_balance_before: 100,
      wallet_balance_after: 600,
      server_seq_num: 'SEQ-1',
      receiptSnapshot: canonicalSnapshot,
      sms_receipt_intent: {
        status: 'pending',
        idempotency_key: `milk_receipt:${TX_ID}`,
        recipient: farmer.phone,
        message: canonicalSnapshot.sms,
        farmer_id: FARMER_ID,
        farmer_name: farmer.name,
        receipt_number: 'MILK-CANONICAL-1',
        transaction_id: String(TX_ID),
        metadata: {
          transactionId: String(TX_ID),
          receiptNumber: 'MILK-CANONICAL-1',
          litres: 10,
          payout: 500,
          cumulativeMilk: 25,
        },
      },
    };
    Transaction.findOne.mockReturnValue(chain(existing));
    Farmer.findOne.mockReturnValue(chain(farmer, { lean: true }));
    Transaction.updateOne.mockImplementation(async (filter, update) => {
      if (
        filter['sms_receipt_intent.status'] &&
        existing.sms_receipt_intent.status !== filter['sms_receipt_intent.status']
      ) {
        return { modifiedCount: 0 };
      }
      for (const [key, value] of Object.entries(update.$set || {})) {
        const intentKey = key.replace(/^sms_receipt_intent\./, '');
        existing.sms_receipt_intent[intentKey] = value;
      }
      return { modifiedCount: 1 };
    });

    // Crash happened after commit and pending intent persistence, before queueing.
    const recovered = await transactionService.recordMilkTransaction(baseInput());
    expect(recovered.duplicate).toBe(true);
    expect(recovered.receiptNum).toBe('MILK-CANONICAL-1');
    expect(recovered.receipt.printable).toBe('CANONICAL ORIGINAL MILK-CANONICAL-1');
    expect(recovered.receipt.copies.reprint).toBe('CANONICAL REPRINT MILK-CANONICAL-1');
    expect(recovered.newBalance).toBe(600);
    expect(recovered.smsQueueStatus).toBe('queued');
    expect(recovered.smsJobId).toBe('job-1');
    expect(existing.sms_receipt_intent.status).toBe('queued');
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
    expect(smsService.sendSMS).toHaveBeenCalledWith(expect.objectContaining({
      to: farmer.phone,
      message: canonicalSnapshot.sms,
      idempotencyKey: `milk_receipt:${TX_ID}`,
      type: 'milk_receipt',
    }));
    expect(smsService.sendSMS.mock.calls[0][0].message).not.toMatch(/sync|retry|outbox|queue/i);
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalled();

    // A further replay sees the queued intent and sends no duplicate farmer SMS.
    const replay = await transactionService.recordMilkTransaction(baseInput());
    expect(replay.duplicate).toBe(true);
    expect(replay.smsQueueStatus).toBe('not_duplicated');
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
  });

  it('keeps the committed collection when SMS queueing fails afterwards', async () => {
    smsService.sendSMS.mockRejectedValue(new Error('provider unavailable'));

    const result = await transactionService.recordMilkTransaction(baseInput());

    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(result.smsQueueStatus).toBe('unknown');
    expect(result.transaction._id).toBe(TX_ID);
  });

  it('attaches post-commit SMS status to sync results without duplicating or touching non-milk rows', async () => {
    const results = [
      {
        idempotency_key: 'milk-sync-1',
        status: 'success',
        data: {
          _id: 'tx-sync-1',
          type: 'milk',
          farmer_id: FARMER_ID,
          cooperativeId: COOP_ID,
          receipt_num: 'SYNC-RCPT-1',
          litres: 3,
          payout: 150,
          wallet_balance_after: 250,
          collectionDate: '2026-12-23',
          collectionShift: 'AM',
          timestamp_server: new Date('2026-12-22T21:30:00.000Z'),
        },
      },
      {
        idempotency_key: 'feed-sync-1',
        status: 'success',
        data: { _id: 'tx-feed-1', type: 'feed' },
      },
      {
        idempotency_key: 'milk-sync-1',
        status: 'duplicate',
        data: { _id: 'tx-sync-1', type: 'milk' },
      },
    ];

    await transactionService.attachSmsStatusToSyncResults(results);

    expect(results[0]).toMatchObject({ smsQueueStatus: 'queued', smsJobId: 'job-1' });
    expect(results[1].smsQueueStatus).toBe('not_requested');
    expect(results[2].smsQueueStatus).toBe('not_duplicated');
    expect(smsService.sendSMS).toHaveBeenCalledTimes(1);
    expect(smsService.sendSMS).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: 'milk_receipt:tx-sync-1',
      type: 'milk_receipt',
    }));
  });
});
