const AuditLog = require('../models/auditLog');

/**
 * Reject a replay of a permanently purged POS/manual request. The audit record
 * retains only the idempotency/device tombstone and receipt identity, not the
 * deleted operational transaction.
 */
const assertNotPurgedIdempotencyKey = async (
  cooperativeId,
  idempotencyKey,
  session = null,
  { deviceId = null, deviceSeqNum = null } = {},
) => {
  if (!cooperativeId) return;
  const matchers = [];
  if (idempotencyKey) matchers.push({ 'metadata.idempotencyKey': String(idempotencyKey) });
  if (deviceId && deviceSeqNum != null) {
    matchers.push({
      'metadata.deviceId': String(deviceId),
      'metadata.deviceSeqNum': Number(deviceSeqNum),
    });
  }
  if (!matchers.length) return;

  let query = AuditLog.findOne({
    action: 'MILK_TRANSACTION_PURGED',
    'metadata.cooperativeId': String(cooperativeId),
    $or: matchers,
  }).select('_id metadata.receiptNumber');
  if (session) query = query.session(session);
  const tombstone = await query.lean();
  if (tombstone) {
    const error = new Error(`This transaction request was permanently purged (receipt ${tombstone.metadata?.receiptNumber || 'unknown'}). Do not replay it.`);
    error.code = 'PURGED_TRANSACTION_REPLAY';
    error.statusCode = 409;
    throw error;
  }
};

module.exports = { assertNotPurgedIdempotencyKey };
