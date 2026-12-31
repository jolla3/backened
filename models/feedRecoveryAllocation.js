const mongoose = require('mongoose');

/**
 * Append-only feed recovery subledger event. An allocation changes a
 * settlement entitlement only; it never writes a wallet Ledger row.
 *
 * delta is the signed entitlement effect used by settlement calculation:
 *   +amount for ORIGINAL / LATE_RECOVERY recovery due
 *   -amount for REVERSAL_CREDIT recovery credit
 * amount is always the positive magnitude.
 */
const feedRecoveryAllocationSchema = new mongoose.Schema(
  {
    cooperativeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Cooperative',
      required: true,
      index: true,
    },
    farmerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Farmer',
      required: true,
      index: true,
    },
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Transaction',
      required: true,
      index: true,
    },
    feedReturnId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FeedReturn',
      index: true,
    },
    originalLineId: { type: String, trim: true },
    originalAllocationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FeedRecoveryAllocation',
    },
    kind: {
      type: String,
      enum: ['ORIGINAL', 'LATE_RECOVERY', 'REVERSAL_CREDIT'],
      required: true,
      index: true,
    },
    // Human-readable immutable source identity: FEED_CHARGE:<txId> or
    // FEED_RETURN:<returnId>. Unique per cooperative so a charge has at most
    // one original/late allocation and a return has exactly one credit.
    sourceKey: { type: String, required: true, trim: true },
    idempotencyKey: { type: String, trim: true },
    originalFeedPeriodKey: { type: String, trim: true, index: true },
    originalFeedPeriod: { type: mongoose.Schema.Types.Mixed },
    // Accounting model of the originating sale. DEFERRED_DEBT charges were
    // never debited from the wallet at purchase, so settlement lock includes
    // their applied recovery in the single SETTLEMENT wallet transfer.
    feedAccountingModel: {
      type: String,
      enum: ['DEFERRED_DEBT', 'LEGACY_WALLET_DEBIT', 'CASH_SALE'],
      index: true,
    },
    intendedYear: { type: Number },
    intendedMonth: { type: Number, min: 1, max: 12 },

    // Target settlement month for this allocation.
    year: { type: Number, required: true },
    month: { type: Number, required: true, min: 1, max: 12 },
    amount: { type: Number, required: true, min: 0.01 },
    delta: { type: Number, required: true },

    status: {
      type: String,
      enum: ['PLANNED', 'APPLIED'],
      default: 'PLANNED',
      index: true,
    },
    appliedSettlementId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Settlement',
      index: true,
    },
    appliedBatchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SettlementBatch',
    },
    appliedAt: Date,
    reason: String,
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    metadata: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true }
);

feedRecoveryAllocationSchema.index(
  { cooperativeId: 1, sourceKey: 1 },
  { unique: true }
);
feedRecoveryAllocationSchema.index(
  { cooperativeId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
  }
);
feedRecoveryAllocationSchema.index({
  cooperativeId: 1,
  farmerId: 1,
  year: 1,
  month: 1,
  status: 1,
});
feedRecoveryAllocationSchema.index({
  cooperativeId: 1,
  originalFeedPeriodKey: 1,
  kind: 1,
});

module.exports =
  mongoose.models.FeedRecoveryAllocation ||
  mongoose.model('FeedRecoveryAllocation', feedRecoveryAllocationSchema);
