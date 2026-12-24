jest.mock('../models/auditLog', () => ({ findOne: jest.fn() }));

const AuditLog = require('../models/auditLog');
const { assertNotPurgedIdempotencyKey } = require('../utils/purgedTransactionGuard');

const makeQuery = (result) => ({
  select: jest.fn().mockReturnThis(),
  session: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(result),
});

describe('purged transaction replay guard', () => {
  beforeEach(() => jest.clearAllMocks());

  it('skips the lookup when there is no cooperative or replay identifier', async () => {
    await assertNotPurgedIdempotencyKey(null, 'key-1');
    await assertNotPurgedIdempotencyKey('coop-1', null);
    expect(AuditLog.findOne).not.toHaveBeenCalled();
  });

  it('looks up the exact cooperative and idempotency key inside the transaction session', async () => {
    const query = makeQuery(null);
    const session = { id: 'session-1' };
    AuditLog.findOne.mockReturnValue(query);

    await assertNotPurgedIdempotencyKey('coop-1', 'manual:key-1', session);

    expect(AuditLog.findOne).toHaveBeenCalledWith({
      action: 'MILK_TRANSACTION_PURGED',
      'metadata.cooperativeId': 'coop-1',
      $or: [{ 'metadata.idempotencyKey': 'manual:key-1' }],
    });
    expect(query.select).toHaveBeenCalledWith('_id metadata.receiptNumber');
    expect(query.session).toHaveBeenCalledWith(session);
    expect(query.lean).toHaveBeenCalledTimes(1);
  });

  it('rejects a request when a purged receipt tombstone matches', async () => {
    AuditLog.findOne.mockReturnValue(makeQuery({ metadata: { receiptNumber: 'RCPT-001' } }));

    await expect(assertNotPurgedIdempotencyKey('coop-1', 'manual:key-1'))
      .rejects.toMatchObject({
        code: 'PURGED_TRANSACTION_REPLAY',
        statusCode: 409,
        message: expect.stringContaining('RCPT-001'),
      });
  });

  it('matches the device sequence when the idempotency key is absent', async () => {
    const query = makeQuery(null);
    AuditLog.findOne.mockReturnValue(query);

    await assertNotPurgedIdempotencyKey('coop-1', null, null, {
      deviceId: 'device-7',
      deviceSeqNum: 42,
    });

    expect(AuditLog.findOne).toHaveBeenCalledWith({
      action: 'MILK_TRANSACTION_PURGED',
      'metadata.cooperativeId': 'coop-1',
      $or: [{ 'metadata.deviceId': 'device-7', 'metadata.deviceSeqNum': 42 }],
    });
    expect(query.session).not.toHaveBeenCalled();
  });
});
