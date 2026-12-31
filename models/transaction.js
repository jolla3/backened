const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema({
  // ─── Device/POS fields ────────────────────────────────────
  device_id: { type: String, index: true },
  device_seq_num: { type: Number, default: 0, index: true },
  qr_hash: { type: String, index: true },
  digital_signature: { type: String },

  // ─── Core transaction data ──────────────────────────────
  receipt_num: {
  type: String,
  required: true,
  unique: true,          // global uniqueness is safe because the 3-letter prefix isolates cooperatives
  index: true,
},
  status: {
    type: String,
    enum: ['completed', 'pending', 'failed'],
    default: 'completed',
    index: true,
  },
  server_seq_num: { type: String },

  timestamp_local: { type: Date, index: true },
  timestamp_server: { type: Date, default: Date.now, index: true },

  // Idempotency is scoped per cooperative so one tenant can never block or
  // observe another tenant's replay key. Uniqueness is enforced by the compound
  // index declared at the bottom of this schema.
  idempotency_key: {
    type: String,
    index: true,
  },
  soft_delta: { type: Number, default: 0 },

  type: {
    type: String,
    enum: ['milk', 'feed'],
    index: true,
  },

  // ─── Milk fields ─────────────────────────────────────────
  litres: { type: Number, default: 0 },
  rate: { type: Number },
  payout: { type: Number, default: 0 },
  sms_receipt_intent: { type: mongoose.Schema.Types.Mixed },

  // ─── Feed fields ─────────────────────────────────────────
  quantity: { type: Number, default: 0 },
  cost: { type: Number, default: 0 },
  product_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Inventory',
    index: true,
  },
  // Purchase-time snapshots keep printed receipts stable after inventory edits.
  productName: { type: String, trim: true, maxlength: 160 },
  unit: { type: String, trim: true, maxlength: 40 },
  category: { type: String, trim: true },
  paymentMethod: {
    type: String,
    enum: ['balance', 'cash'],
    default: 'balance',
    index: true,
  },
  // Distinguishes the deferred feed-debt model from legacy balance feed sales
  // that posted an immediate FEED_DEBIT wallet row. Historical rows have no
  // value and remain readable as legacy wallet-debit sales.
  feedAccountingModel: {
    type: String,
    enum: ['DEFERRED_DEBT'],
    index: true,
  },
  // Whether this transaction immediately changed the wallet balance. Deferred
  // feed debt and cash sales both leave the wallet unchanged (false).
  balanceAdjusted: { type: Boolean, default: false },
  // Concurrency revision for immutable sale-line return processing. It is
  // touched under a guarded update; original financial values never change.
  returnRevision: { type: Number, default: 0, min: 0 },

  // Client-captured audit metadata for offline/POS collections. Financial
  // calculations always use the authoritative server rate below.
  clientRateSnapshot: { type: Number },
  clientRateVersionId: { type: String, trim: true, maxlength: 120 },
  clientId: { type: String, trim: true, maxlength: 160 },

  // Feed accounting period snapshot captured at sale time in Africa/Nairobi.
  // Kept on the transaction so later closing-day config changes do not move
  // historical sales into a different period.
  feedPeriod: { type: mongoose.Schema.Types.Mixed },
  receiptSnapshot: { type: mongoose.Schema.Types.Mixed },

  // Person who physically received the feed; distinct from the sale operator.
  // Optional on the schema for backwards compatibility with historical rows.
  collectedBy: { type: String, trim: true, maxlength: 120 },

  // Groups multi-product feed purchases
  purchaseId: {
    type: mongoose.Schema.Types.ObjectId,
    index: true,
  },

  // Historical wallet snapshot at time of transaction (receipt integrity)
  wallet_balance_before: { type: Number },
  wallet_balance_after: { type: Number },

  // ─── Relationships ──────────────────────────────────────
  farmer_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Farmer',
    index: true,
  },
  porter_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Porter',
    index: true,
  },
  rate_version_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'RateVersion',
    index: true,
  },
  cooperativeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cooperative',
    required: true,
    index: true,
  },
  branch_id: { type: String, index: true },
  admin_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    index: true,
  },

  // ─── Zone ──────────────────────────────────────────────
  zoneId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Zone',
    index: true,
  },
  zone: { type: String, trim: true, index: true },

  // ─── Collection information ─────────────────────────────
  collectionDate: {
    type: String,
    required: true,
    index: true,
    match: /^\d{4}-\d{2}-\d{2}$/,
  },
  collectionShift: {
    type: String,
    enum: ['AM', 'PM'],
    required: true,
    index: true,
  },

  // ─── Audit ──────────────────────────────────────────────
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },

  entryMethod: {
    type: String,
    enum: ['manual', 'pos'],
    default: 'manual',
    index: true,
  },

  // Groups independent manual milk transactions entered in one missed-collection batch.
  manualBatchId: { type: String, index: true },
  manualBatchSize: { type: Number, min: 1, max: 62 },

  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { timestamps: true });

// ─── Indexes ──────────────────────────────────────────────────

transactionSchema.index({ farmer_id: 1, collectionDate: -1 });
transactionSchema.index({ porter_id: 1, collectionDate: -1 });
transactionSchema.index({
  cooperativeId: 1,
  collectionDate: 1,
  collectionShift: 1,
});
transactionSchema.index({ cooperativeId: 1, createdBy: 1, timestamp_server: -1 });
transactionSchema.index({ cooperativeId: 1, purchaseId: 1 });
// Reporting/analytics: completed business rows by type and Nairobi business date.
transactionSchema.index({ cooperativeId: 1, type: 1, status: 1, timestamp_server: -1 });
transactionSchema.index({ cooperativeId: 1, type: 1, status: 1, collectionDate: 1 });
transactionSchema.index({ cooperativeId: 1, type: 1, status: 1, zone: 1, timestamp_server: -1 });
transactionSchema.index({ device_id: 1, timestamp_server: -1 });
transactionSchema.index(
  { cooperativeId: 1, idempotency_key: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotency_key: { $type: 'string', $gt: '' } },
  }
);

// One milk entry per farmer per date + shift
transactionSchema.index(
  {
    cooperativeId: 1,
    farmer_id: 1,
    collectionDate: 1,
    collectionShift: 1,
  },
  {
    unique: true,
    partialFilterExpression: { type: 'milk' },
  }
);

const Transaction =
  mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);
module.exports = Transaction;