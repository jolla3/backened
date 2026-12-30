jest.mock('mongoose', () => ({
  ...jest.requireActual('mongoose'),
  startSession: jest.fn(),
}));
jest.mock('../models/transaction', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/farmer', () => ({ findOne: jest.fn() }));
jest.mock('../models/porter', () => ({ findOne: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../models/rateVersion', () => ({}));
jest.mock('../models/ledger', () => ({ create: jest.fn() }));
jest.mock('../utils/ledgerUtils', () => ({ updateFarmerBalance: jest.fn() }));
jest.mock('../services/transactionService', () => ({
  generateServerSeqNum: jest.fn(),
  getActiveRateVersion: jest.fn(),
}));
jest.mock('../utils/receiptNumberGenerator', () => ({ generateReceiptNum: jest.fn() }));
jest.mock('../utils/receiptFormatter', () => ({ formatMilkBatchReceipt: jest.fn() }));
jest.mock('../services/smsService', () => ({ queueSMS: jest.fn() }));
jest.mock('../services/cumulativeMilkService', () => ({ getCumulativeMilk: jest.fn() }));
jest.mock('../services/cooperativeSmsMigration', () => ({
  ensureCooperativeSmsDefaults: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/purgedTransactionGuard', () => ({
  assertNotPurgedIdempotencyKey: jest.fn().mockResolvedValue(undefined),
}));

const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Cooperative = require('../models/cooperative');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Ledger = require('../models/ledger');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { generateServerSeqNum, getActiveRateVersion } = require('../services/transactionService');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator');
const receiptFormatter = require('../utils/receiptFormatter');
const smsService = require('../services/smsService');
const milkService = require('../services/milkService');
const { assertNotPurgedIdempotencyKey } = require('../utils/purgedTransactionGuard');

const cooperative = { _id: 'coop-1', name: 'Example Cooperative', smsEnabled: true };
const farmer = { _id: 'farmer-1', name: 'Farmer Example', farmer_code: 'F001', phone: '0712345678', currentBalance: 100 };
const porter = { _id: 'porter-1', name: 'Porter Example' };

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(undefined),
  abortTransaction: jest.fn().mockResolvedValue(undefined),
  endSession: jest.fn().mockResolvedValue(undefined),
  inTransaction: jest.fn(() => true),
});

const makeExistingQuery = (rows = []) => ({
  select: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(rows),
});

const validInput = {
  cooperativeId: 'coop-1',
  farmerId: 'farmer-1',
  porterId: 'porter-1',
  createdBy: 'user-1',
  entries: [
    { collectionDate: '2026-12-01', collectionShift: 'AM', litres: 20.5 },
    { collectionDate: '2026-12-02', collectionShift: 'PM', litres: 18.75 },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  cooperative.smsEnabled = true;
  const session = makeSession();
  mongoose.startSession.mockResolvedValue(session);
  Cooperative.findById.mockReturnValue({ session: jest.fn().mockResolvedValue(cooperative) });
  Farmer.findOne.mockReturnValue({ session: jest.fn().mockResolvedValue(farmer) });
  Porter.findOne.mockReturnValue({ session: jest.fn().mockResolvedValue(porter) });
  Transaction.find.mockReturnValue(makeExistingQuery([]));
  Transaction.create.mockImplementation(async ([document]) => ([{ _id: `transaction-${Transaction.create.mock.calls.length}`, ...document }]));
  Ledger.create.mockImplementation(async (documents) =>
    (Array.isArray(documents) ? documents : [documents]).map((document, index) => ({
      _id: `ledger-${Ledger.create.mock.calls.length}-${index}`,
      ...document,
    }))
  );
  Porter.findByIdAndUpdate.mockResolvedValue(null);
  updateFarmerBalance.mockResolvedValue({ _id: farmer._id });
  getActiveRateVersion.mockReset().mockImplementation(async (_coop, _type, date) => (
    date === '2026-12-01'
      ? { rate: 40, rate_version_id: 'rate-1' }
      : { rate: 45, rate_version_id: 'rate-2' }
  ));
  generateReceiptNum.mockImplementation(async () => `RCPT-${generateReceiptNum.mock.calls.length}`);
  generateServerSeqNum.mockImplementation(async () => `SEQ-${generateServerSeqNum.mock.calls.length}`);
  receiptFormatter.formatMilkBatchReceipt.mockReturnValue({
    sms: 'one cumulative SMS',
    printable: 'printable statement',
    document: { receiptType: 'batch_statement', transactionReference: 'batch-ref' },
    copies: { original: 'printable statement', reprint: 'reprint statement' },
  });
  smsService.queueSMS.mockResolvedValue({ queued: true, jobId: 'sms-1' });
});

describe('addManualMilkEntryBatch', () => {
  it('creates separate historical-rate transactions and ledger credits with one atomic cumulative SMS', async () => {
    const result = await milkService.addManualMilkEntryBatch(validInput);

    expect(assertNotPurgedIdempotencyKey).toHaveBeenNthCalledWith(
      1, 'coop-1', 'manual:coop-1:farmer-1:2026-12-01:AM', expect.any(Object)
    );
    expect(assertNotPurgedIdempotencyKey).toHaveBeenNthCalledWith(
      2, 'coop-1', 'manual:coop-1:farmer-1:2026-12-02:PM', expect.any(Object)
    );
    expect(Transaction.create).toHaveBeenCalledTimes(2);
    const transactionRows = Transaction.create.mock.calls.map(([rows]) => rows[0]);
    expect(transactionRows.map((row) => [row.collectionDate, row.collectionShift, row.litres])).toEqual([
      ['2026-12-01', 'AM', 20.5],
      ['2026-12-02', 'PM', 18.75],
    ]);
    expect(transactionRows.every((row) => row.entryMethod === 'manual')).toBe(true);
    expect(new Set(transactionRows.map((row) => row.manualBatchId)).size).toBe(1);
    expect(transactionRows.every((row) => row.manualBatchSize === 2)).toBe(true);

    expect(getActiveRateVersion).toHaveBeenNthCalledWith(1, 'coop-1', 'milk', '2026-12-01');
    expect(getActiveRateVersion).toHaveBeenNthCalledWith(2, 'coop-1', 'milk', '2026-12-02');
    expect(Ledger.create).toHaveBeenCalledTimes(1);
    const ledgerDocs = Ledger.create.mock.calls[0][0];
    expect(ledgerDocs).toHaveLength(2);
    expect(ledgerDocs.map((row) => [row.type, row.amount, row.runningBalance, row.postingSeq])).toEqual([
      ['MILK_CREDIT', 820, 920, 1],
      ['MILK_CREDIT', 843.75, 1763.75, 2],
    ]);
    expect(Ledger.create.mock.calls[0][1]).toEqual({ session: expect.anything(), ordered: true });
    expect(updateFarmerBalance).toHaveBeenCalledTimes(1);
    expect(updateFarmerBalance).toHaveBeenCalledWith(
      'farmer-1',
      1763.75,
      expect.anything(),
      expect.anything(),
      { cooperativeId: 'coop-1', currentBalance: 100, lastLedgerId: null },
      { lastPostingSeq: 2 },
    );
    expect(Porter.findByIdAndUpdate).toHaveBeenCalledWith('porter-1', {
      $inc: { 'totals.litresCollected': 39.25, 'totals.transactionsCount': 2 },
    }, { session: expect.anything() });

    expect(smsService.queueSMS).toHaveBeenCalledTimes(1);
    expect(smsService.queueSMS).toHaveBeenCalledWith(expect.objectContaining({
      message: 'one cumulative SMS',
      session: expect.anything(),
      idempotencyKey: expect.stringContaining('missed-milk-batch:'),
    }));
    expect(result).toMatchObject({
      success: true,
      batchNumber: result.batchId.slice(0, 8).toUpperCase(),
      receiptNumber: result.batchId.slice(0, 8).toUpperCase(),
      entryCount: 2,
      totalLitres: 39.25,
      totalPayout: 1663.75,
      previousBalance: 100,
      newBalance: 1763.75,
      smsQueued: true,
      receipt: {
        printable: 'printable statement',
        document: { receiptType: 'batch_statement', transactionReference: 'batch-ref' },
        copies: { original: 'printable statement', reprint: 'reprint statement' },
      },
    });
    const session = await mongoose.startSession.mock.results[0].value;
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('skips SMS without failing the batch when cooperative SMS is disabled', async () => {
    cooperative.smsEnabled = false;

    const result = await milkService.addManualMilkEntryBatch(validInput);

    expect(smsService.queueSMS).not.toHaveBeenCalled();
    expect(result.smsQueued).toBe(false);
    expect(result.smsReason).toBe('SMS is disabled for this cooperative');
    const session = await mongoose.startSession.mock.results[0].value;
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate date/shift rows before opening a database transaction', async () => {
    await expect(milkService.addManualMilkEntryBatch({
      ...validInput,
      entries: [
        { collectionDate: '2026-12-01', collectionShift: 'AM', litres: 20 },
        { collectionDate: '2026-12-01', collectionShift: 'AM', litres: 21 },
      ],
    })).rejects.toThrow('A collection date and shift may appear only once');

    expect(mongoose.startSession).not.toHaveBeenCalled();
    expect(Transaction.create).not.toHaveBeenCalled();
  });

  it('aborts the entire batch if any selected date already has a milk record', async () => {
    Transaction.find.mockReturnValue(makeExistingQuery([
      { collectionDate: '2026-12-02', collectionShift: 'PM' },
    ]));

    await expect(milkService.addManualMilkEntryBatch(validInput)).rejects.toMatchObject({
      code: 'DUPLICATE_MILK_ENTRY',
      statusCode: 409,
    });

    const session = await mongoose.startSession.mock.results[0].value;
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(Transaction.create).not.toHaveBeenCalled();
    expect(smsService.queueSMS).not.toHaveBeenCalled();
  });

  it('aborts all writes when a historical rate is missing for any date', async () => {
    getActiveRateVersion
      .mockReset()
      .mockResolvedValueOnce({ rate: 40, rate_version_id: 'rate-1' })
      .mockResolvedValueOnce(null);

    await expect(milkService.addManualMilkEntryBatch(validInput)).rejects.toThrow(
      'No valid milk rate is configured for 2026-12-02'
    );

    const session = await mongoose.startSession.mock.results[0].value;
    expect(Transaction.create).toHaveBeenCalledTimes(1);
    expect(Ledger.create).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(smsService.queueSMS).not.toHaveBeenCalled();
  });

  it('aborts all writes when the farmer balance changed concurrently', async () => {
    updateFarmerBalance.mockResolvedValue(null);

    await expect(milkService.addManualMilkEntryBatch(validInput)).rejects.toMatchObject({
      code: 'FARMER_BALANCE_CONFLICT',
      statusCode: 409,
    });

    const session = await mongoose.startSession.mock.results[0].value;
    expect(session.startTransaction).toHaveBeenCalledTimes(3);
    expect(session.abortTransaction).toHaveBeenCalledTimes(3);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(smsService.queueSMS).not.toHaveBeenCalled();
  });

  it('aborts the whole batch when the cumulative SMS outbox write fails', async () => {
    smsService.queueSMS.mockRejectedValueOnce(new Error('Outbox unavailable'));

    await expect(milkService.addManualMilkEntryBatch(validInput)).rejects.toThrow('Outbox unavailable');

    const session = await mongoose.startSession.mock.results[0].value;
    expect(Transaction.create).toHaveBeenCalledTimes(2);
    expect(Ledger.create).toHaveBeenCalledTimes(1);
    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalledTimes(1);
  });

  it('commits without SMS when the farmer has no phone number', async () => {
    Farmer.findOne.mockReturnValue({
      session: jest.fn().mockResolvedValue({ ...farmer, phone: '' }),
    });

    const result = await milkService.addManualMilkEntryBatch(validInput);

    expect(smsService.queueSMS).not.toHaveBeenCalled();
    expect(result.smsQueued).toBe(false);
    expect(result.smsReason).toBe('Farmer has no phone number');
    const session = await mongoose.startSession.mock.results[0].value;
    expect(session.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed rows and spans longer than 31 days before opening a transaction', async () => {
    await expect(milkService.addManualMilkEntryBatch({
      ...validInput,
      entries: [],
    })).rejects.toThrow('Provide between 1 and 62 daily collection entries');

    await expect(milkService.addManualMilkEntryBatch({
      ...validInput,
      entries: [{ collectionDate: '2999-01-01', collectionShift: 'AM', litres: 10 }],
    })).rejects.toThrow('cannot be in the future');

    await expect(milkService.addManualMilkEntryBatch({
      ...validInput,
      entries: [{ collectionDate: '2026-12-01', collectionShift: 'NOON', litres: 10 }],
    })).rejects.toThrow('must be AM or PM');

    await expect(milkService.addManualMilkEntryBatch({
      ...validInput,
      entries: [{ collectionDate: '2026-12-01', collectionShift: 'AM', litres: 0 }],
    })).rejects.toThrow('must be greater than zero');

    await expect(milkService.addManualMilkEntryBatch({
      ...validInput,
      entries: [
        { collectionDate: '2026-01-01', collectionShift: 'AM', litres: 10 },
        { collectionDate: '2026-02-02', collectionShift: 'AM', litres: 10 },
      ],
    })).rejects.toThrow('cannot span more than 31 calendar days');

    expect(mongoose.startSession).not.toHaveBeenCalled();
    expect(Transaction.create).not.toHaveBeenCalled();
  });
});
