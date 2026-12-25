// Canonical milk receipt contract shared by /sync/batch and /pos/milk.
// Only backend-committed transaction/farmer/cooperative/wallet state is used.
const { formatMilkReceipt } = require('../utils/receiptFormatter');

const toNullableNumber = (value) => {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const toId = (value) => (value == null ? null : String(value));

/** Deterministic per-transaction SMS receipt idempotency key. */
const buildSmsReceiptIdempotencyKey = (txId) => `milk_receipt:${txId}`;

const buildMilkReceiptSnapshot = ({
  transaction,
  transactionId,
  cooperative,
  farmer,
  walletBalance,
  cumulativeLitres,
  litres,
  rate,
  payout,
  collectionDate,
  collectionShift,
  isReprint = false,
}) => {
  const tx = transaction || {};
  const txId = toId(transactionId || tx._id || tx.id);
  const receiptNum = tx.receipt_num || tx.receiptNum || null;
  const litresValue = toNullableNumber(litres ?? tx.litres) ?? 0;
  const payoutValue = toNullableNumber(payout ?? tx.payout) ?? 0;
  const walletBalanceValue = toNullableNumber(walletBalance);
  const rateValue = toNullableNumber(rate ?? tx.rate);
  const cumulativeValue = toNullableNumber(cumulativeLitres) ?? 0;
  const coopName = cooperative?.name || 'COOPERATIVE';
  const farmerName = farmer?.name || '';
  const farmerCode = farmer?.farmer_code || farmer?.code || '';
  const dateValue = collectionDate || tx.collectionDate || null;
  const shiftValue = collectionShift || tx.collectionShift || null;

  const receipt = formatMilkReceipt({
    cooperativeName: coopName,
    receiptNumber: receiptNum,
    farmerName,
    farmerCode,
    litres: litresValue,
    rate: rateValue,
    payout: payoutValue,
    walletBalance: walletBalanceValue,
    cumulativeMilk: cumulativeValue,
    collectionDate: dateValue,
    collectionShift: shiftValue,
    isReprint,
  });

  return {
    schemaVersion: 'dairyhub.receipt/v1',
    receiptType: 'milk_collection',
    transactionId: txId,
    transactionReference: receiptNum,
    receiptNum,
    receiptNumber: receiptNum,
    serverSeqNum: tx.server_seq_num || tx.serverSeqNum || null,
    cooperativeId: toId(cooperative?._id || cooperative?.id || tx.cooperativeId),
    cooperativeName: coopName,
    farmerId: toId(farmer?._id || farmer?.id || tx.farmer_id),
    farmerName,
    farmerCode,
    litres: litresValue,
    rate: rateValue,
    payout: payoutValue,
    walletBalanceAfter: walletBalanceValue,
    cumulativeMilk: cumulativeValue,
    collectionDate: dateValue,
    collectionShift: shiftValue,
    issuedAt: tx.timestamp_server ? new Date(tx.timestamp_server).toISOString() : null,
    printable: receipt.printable,
    copies: receipt.copies,
    document: receipt.document,
    sms: receipt.sms,
    receipt: {
      receiptNum,
      printable: receipt.printable,
      copies: receipt.copies,
      document: receipt.document,
      sms: receipt.sms,
    },
  };
};

/**
 * Derive the canonical result envelope for an accepted or replayed milk
 * transaction. A stored snapshot is authoritative; legacy rows without a
 * snapshot are rebuilt from committed transaction/farmer/cooperative state.
 */
const deriveCanonicalMilkData = (transaction, options = {}) => {
  const tx = transaction && typeof transaction.toObject === 'function'
    ? transaction.toObject()
    : (transaction || {});
  const stored = tx.receiptSnapshot && tx.receiptSnapshot.schemaVersion === 'dairyhub.receipt/v1'
    ? tx.receiptSnapshot
    : null;
  const snapshot = stored || options.snapshot || null;
  const receipt = snapshot?.receipt || {
    receiptNum: null,
    printable: null,
    copies: null,
    document: null,
    sms: null,
  };
  const receiptNum = tx.receipt_num || tx.receiptNum || snapshot?.receiptNum || snapshot?.receiptNumber || null;
  const walletBalanceAfter =
    snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'walletBalanceAfter')
      ? snapshot.walletBalanceAfter
      : toNullableNumber(tx.wallet_balance_after);
  const litres = snapshot?.litres ?? toNullableNumber(tx.litres);
  const rate = snapshot?.rate ?? toNullableNumber(tx.rate);
  const payout = snapshot?.payout ?? toNullableNumber(tx.payout) ?? 0;
  const farmerName = snapshot?.farmerName ?? options.farmerName ?? null;
  const farmerCode = snapshot?.farmerCode ?? options.farmerCode ?? null;
  const cooperativeName = snapshot?.cooperativeName ?? options.cooperativeName ?? null;

  return {
    ...tx,
    _id: tx._id ?? tx.id ?? null,
    id: tx.id ?? tx._id ?? null,
    receipt_num: receiptNum,
    receiptNum,
    type: tx.type || 'milk',
    status: tx.status || 'completed',
    litres,
    rate,
    rate_snapshot: rate,
    payout,
    wallet_balance_after: walletBalanceAfter,
    newBalance: walletBalanceAfter,
    walletBalance: walletBalanceAfter,
    farmer_id: tx.farmer_id ?? snapshot?.farmerId ?? null,
    farmer_name: farmerName,
    farmer_code: farmerCode,
    farmerName,
    farmerCode,
    cooperativeId: tx.cooperativeId ?? snapshot?.cooperativeId ?? null,
    cooperative_name: cooperativeName,
    collectionDate: tx.collectionDate ?? snapshot?.collectionDate ?? null,
    collectionShift: tx.collectionShift ?? snapshot?.collectionShift ?? null,
    timestamp_local: tx.timestamp_local ?? null,
    timestamp_server: tx.timestamp_server ?? null,
    receipt: {
      receiptNum,
      printable: receipt.printable ?? null,
      copies: receipt.copies ?? null,
      document: receipt.document ?? null,
      sms: receipt.sms ?? null,
      qrImage: tx.qrImage ?? null,
    },
    printable: receipt.printable ?? null,
    copies: receipt.copies ?? null,
    document: receipt.document ?? null,
    receiptSnapshot: snapshot || tx.receiptSnapshot || null,
    sms_receipt_intent: tx.sms_receipt_intent || null,
  };
};

module.exports = {
  toNullableNumber,
  buildSmsReceiptIdempotencyKey,
  buildMilkReceiptSnapshot,
  deriveCanonicalMilkData,
};
