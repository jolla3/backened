jest.mock('../models/payment', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  aggregate: jest.fn(),
}));
jest.mock('../models/settlement', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/SettlementBatch', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/farmer', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
}));
jest.mock('../models/ledger', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
}));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/auditLog', () => ({ create: jest.fn().mockResolvedValue({}) }));

const mongoose = require('mongoose');
const Payment = require('../models/payment');
const Settlement = require('../models/settlement');
const settlementService = require('../services/settlementService');
const { buildSettlement } = require('../services/reports/settlementService');

const COOP_ID = '64c000000000000000000001';
const SETTLEMENT_ID = '64c000000000000000000002';
const PAYMENT_ID = '64c000000000000000000003';

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn(),
  abortTransaction: jest.fn(),
  endSession: jest.fn(),
  inTransaction: jest.fn(() => true),
});

const thenable = (value) => {
  const obj = {
    session: jest.fn(() => obj),
    lean: jest.fn(() => Promise.resolve(value)),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
    catch: (reject) => Promise.resolve(value).catch(reject),
  };
  return obj;
};

const settlement = (overrides = {}) => ({
  _id: SETTLEMENT_ID,
  cooperativeId: COOP_ID,
  farmerId: 'farmer-1',
  batchId: 'batch-1',
  settlementNumber: 'SET-1',
  status: 'SETTLED',
  accountingVersion: 2,
  settlementAmount: 500,
  amountPayable: 500,
  totalPayable: 500,
  amountPaid: 0,
  pendingReserved: 0,
  writtenOffNet: 0,
  paymentStatus: 'UNPAID',
  ...overrides,
});

describe('Batch 5 settlements and payments', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('records a pending payment with an atomic reservation without marking the settlement paid', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    const doc = settlement();
    Settlement.findOne.mockReturnValue(thenable(doc));
    Settlement.findOneAndUpdate.mockResolvedValue(
      settlement({ pendingReserved: 200, paymentStatus: 'UNPAID' })
    );
    Payment.findOne.mockReturnValue(thenable(null));
    Payment.create.mockResolvedValue([{ _id: PAYMENT_ID, status: 'PENDING', amount: 200 }]);

    const result = await settlementService.recordPayment(
      SETTLEMENT_ID,
      { amount: 200, method: 'MPESA' },
      'user-1',
      COOP_ID,
      null,
      'pay-key-1'
    );

    const createArg = Payment.create.mock.calls[0][0][0];
    expect(String(createArg.cooperativeId)).toBe(COOP_ID);
    expect(createArg).toMatchObject({
      amount: 200,
      status: 'PENDING',
      idempotencyKey: 'pay-key-1',
    });
    const reservation = Settlement.findOneAndUpdate.mock.calls[0];
    expect(reservation[1]).toEqual({ $inc: { pendingReserved: 200 } });
    expect(result.payment.status).toBe('PENDING');
    expect(result.settlement.pendingReserved).toBe(200);
    expect(result.settlement.amountPaid).toBe(0);
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it('returns an existing payment for a repeated idempotency key', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    Settlement.findOne.mockReturnValue(thenable(settlement()));
    Payment.findOne.mockReturnValue(thenable({ _id: PAYMENT_ID, status: 'PENDING', settlementId: SETTLEMENT_ID, amount: 200, method: 'CASH' }));

    const result = await settlementService.recordPayment(
      SETTLEMENT_ID,
      { amount: 200, method: 'CASH' },
      'user-1',
      COOP_ID,
      null,
      'pay-key-1'
    );

    expect(Payment.create).not.toHaveBeenCalled();
    expect(Settlement.findOneAndUpdate).not.toHaveBeenCalled();
    expect(result.idempotentReplay).toBe(true);
  });

  it('confirms payment atomically, releases reservation and updates amountPaid', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);

    Payment.findOne.mockReturnValue(thenable({
      _id: PAYMENT_ID,
      settlementId: SETTLEMENT_ID,
      amount: 200,
      status: 'PENDING',
    }));
    Payment.findOneAndUpdate.mockResolvedValue({
      _id: PAYMENT_ID,
      settlementId: SETTLEMENT_ID,
      amount: 200,
      status: 'CONFIRMED',
    });
    Settlement.findOneAndUpdate
      .mockResolvedValueOnce(settlement({ pendingReserved: 0, amountPaid: 200 }))
      .mockResolvedValueOnce(settlement({ pendingReserved: 0, amountPaid: 200, paymentStatus: 'PARTIALLY_PAID' }));

    const result = await settlementService.confirmPayment(
      PAYMENT_ID,
      'user-1',
      'MPESA-REF',
      COOP_ID
    );

    const confirmCall = Payment.findOneAndUpdate.mock.calls[0];
    expect(String(confirmCall[0].cooperativeId)).toBe(COOP_ID);
    expect(confirmCall[0]).toMatchObject({ _id: PAYMENT_ID, status: 'PENDING' });
    expect(confirmCall[1].$set.status).toBe('CONFIRMED');
    expect(confirmCall[2]).toEqual(expect.objectContaining({ returnDocument: 'after' }));
    const reservationRelease = Settlement.findOneAndUpdate.mock.calls[0];
    expect(reservationRelease[1]).toEqual({
      $inc: { pendingReserved: -200, amountPaid: 200 },
    });
    expect(reservationRelease[2]).toEqual(expect.objectContaining({ returnDocument: 'after' }));
    expect(result.settlement.amountPaid).toBe(200);
    expect(result.settlement.paymentStatus).toBe('PARTIALLY_PAID');
    expect(session.commitTransaction).toHaveBeenCalled();
  });

  it('rejects confirmation when the settlement reservation changed concurrently', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);

    Payment.findOne.mockReturnValue(thenable({
      _id: PAYMENT_ID,
      settlementId: SETTLEMENT_ID,
      amount: 200,
      status: 'PENDING',
    }));
    Payment.findOneAndUpdate.mockResolvedValue({
      _id: PAYMENT_ID,
      settlementId: SETTLEMENT_ID,
      amount: 200,
      status: 'CONFIRMED',
    });
    Settlement.findOneAndUpdate.mockResolvedValue(null);

    await expect(
      settlementService.confirmPayment(PAYMENT_ID, 'user-1', null, COOP_ID)
    ).rejects.toThrow(/changed concurrently/i);
    expect(session.abortTransaction).toHaveBeenCalled();
  });

  it('rejects a payment reservation that would exceed the outstanding settlement amount', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);

    Settlement.findOne
      .mockReturnValueOnce(thenable(settlement({ amountPaid: 300, pendingReserved: 100, settlementAmount: 500 })))
      .mockReturnValueOnce(thenable(settlement({ amountPaid: 300, pendingReserved: 100, settlementAmount: 500 })));
    Settlement.findOneAndUpdate.mockResolvedValue(null);
    Payment.findOne.mockReturnValue(thenable(null));

    await expect(
      settlementService.recordPayment(
        SETTLEMENT_ID,
        { amount: 200, method: 'BANK' },
        'user-1',
        COOP_ID
      )
    ).rejects.toThrow(/exceeds outstanding settlement capacity/i);
    expect(Payment.create).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalled();
  });

  it('report separates period net, current payable and feed deductions', () => {
    const report = buildSettlement({
      settlements: [
        {
          status: 'GENERATED',
          netPayable: 1000,
          amountPayable: 700,
          totalPayable: 700,
          amountPaid: 0,
          totalDeductions: 300,
          deductions: [
            { type: 'FEED', amount: 250 },
            { type: 'PENALTY', amount: 50 },
          ],
          grossMilkEarnings: 1300,
          bonuses: 0,
        },
        {
          status: 'SETTLED',
          netPayable: 500,
          amountPayable: 500,
          totalPayable: 500,
          amountPaid: 500,
          totalDeductions: 0,
          deductions: [],
          grossMilkEarnings: 500,
          bonuses: 0,
        },
      ],
    });

    expect(report.summary.totalNetPayable).toBe(1500);
    expect(report.summary.totalPayable).toBe(1200);
    expect(report.summary.totalPaid).toBe(500);
    expect(report.summary.totalFeedDeductions).toBe(250);
    expect(report.summary.totalOtherDeductions).toBe(50);
    expect(report.summary.totalPendingAmount).toBe(700);
  });

  it('defines the persisted settlement alias fields in the schema', () => {
    const ActualSettlement = jest.requireActual('../models/settlement');
    const paths = ActualSettlement.schema.paths;
    for (const field of [
      'periodNet',
      'closingBalance',
      'amountPayable',
      'amountOwedToCoop',
      'payableToFarmer',
      'amountOwedByFarmer',
      'netPosition',
    ]) {
      expect(paths[field]).toBeDefined();
    }
  });

  it('persists ledger idempotency keys with cooperative-scoped uniqueness', () => {
    const Ledger = jest.requireActual('../models/ledger');
    expect(Ledger.schema.paths.idempotencyKey).toBeDefined();
    expect(Ledger.schema.paths.batchId).toBeDefined();

    const idempotentIndex = Ledger.schema
      .indexes()
      .find(([keys]) => keys.cooperativeId === 1 && keys.idempotencyKey === 1);
    expect(idempotentIndex).toBeDefined();
    expect(idempotentIndex[1]).toMatchObject({ unique: true });
  });
});
