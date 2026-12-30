const mongoose = require('mongoose');

/**
 * Immutable transaction-line-level feed return/refund fact.
 * Original Transaction lines and earlier FeedReturn rows are never edited.
 */
const feedReturnSchema = new mongoose.Schema(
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
    originalTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Transaction',
      required: true,
      index: true,
    },
    // Immutable line identifier for the original Transaction sale line.
    // Each product line is its own immutable Transaction row, so its _id is
    // the canonical line id.
    originalLineId: { type: String, required: true, trim: true, index: true },
    purchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Transaction',
    },
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Inventory',
    },
    productName: { type: String, trim: true },

    quantity: { type: Number, required: true, min: 0.000001 },
    amount: { type: Number, required: true, min: 0.01 },
    unitPrice: { type: Number, default: 0 },
    restockQuantity: { type: Number, default: 0, min: 0 },
    writeOffQuantity: { type: Number, default: 0, min: 0 },
    refundMethod: {
      type: String,
      enum: ['WALLET', 'CASH'],
      required: true,
    },
    cashRefundAmount: { type: Number, default: 0, min: 0 },
    walletCreditAmount: { type: Number, default: 0, min: 0 },

    originalFeedPeriodKey: { type: String, trim: true, index: true },
    originalFeedPeriod: { type: mongoose.Schema.Types.Mixed },
    originalPaymentMethod: {
      type: String,
      enum: ['balance', 'cash'],
      required: true,
    },

    ledgerEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Ledger',
    },
    recoveryAllocationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FeedRecoveryAllocation',
    },
    reason: { type: String, trim: true, required: true },
    idempotencyKey: { type: String, trim: true },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    status: {
      type: String,
      enum: ['COMPLETED'],
      default: 'COMPLETED',
    },
  },
  { timestamps: true }
);

feedReturnSchema.index(
  { cooperativeId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
  }
);
feedReturnSchema.index({ cooperativeId: 1, originalTransactionId: 1, createdAt: 1 });

module.exports =
  mongoose.models.FeedReturn || mongoose.model('FeedReturn', feedReturnSchema);
