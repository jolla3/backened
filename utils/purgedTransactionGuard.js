const AuditLog = require('../models/auditLog');

/**
 * Prevent an offline/client retry from recreating an operational transaction
 * that a platform developer permanently purged. The audit tombstone retains
 * only the idempotency key and target receipt/IDs, not the removed transaction.
 */
const assertNotPurgedIdempotencyKey = async (cooperativeId, idempotencyKey, session = null) => {
  if (!cooperativeId || !idempotencyKey) return;

  let query = AuditLog.findOne({
    action: 'MILK_TRANSACTION_PURGED',
    'metadata.cooperativeId': String(cooperativeId),
    'metadata.idempotencyKey': String(idempotencyKey),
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
