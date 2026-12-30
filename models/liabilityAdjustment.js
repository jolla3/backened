const mongoose = require('mongoose');

/**
 * Explicit noncash liability adjustment. WRITE_OFF increases writtenOffNet and
 * reduces unpaid liability; REINSTATEMENT reverses a prior discharge.
 * Never touches wallet W or confirmed cash K.
 */
const liabilityAdjustmentSchema = new mongoose.Schema(
  {
    cooperativeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Cooperative',
      required: true,
      index: true,
    },
    settlementId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Settlement',
      required: true,
      index: true,
    },
    farmerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Farmer',
      required: true,
      index: true,
    },
    batchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SettlementBatch',
      index: true,
    },
    kind: {
      type: String,
      enum: ['WRITE_OFF', 'REINSTATEMENT'],
      required: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    reason: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    requestedAt: { type: Date, default: Date.now },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    approvedAt: Date,
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    rejectedAt: Date,
    rejectionReason: String,
    appliedAt: Date,
    approvalNotes: String,
    idempotencyKey: { type: String, trim: true },
  },
  { timestamps: true }
);

liabilityAdjustmentSchema.index(
  { cooperativeId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
  }
);
liabilityAdjustmentSchema.index({ cooperativeId: 1, settlementId: 1, status: 1 });

module.exports =
  mongoose.models.LiabilityAdjustment ||
  mongoose.model('LiabilityAdjustment', liabilityAdjustmentSchema);
