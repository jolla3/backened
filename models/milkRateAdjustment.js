const mongoose = require('mongoose');

const milkRateAdjustmentSchema = new mongoose.Schema({
  cooperativeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cooperative',
    required: true,
  },
  reconciliationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MilkRateReconciliation',
    required: true,
    index: true,
  },
  transactionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Transaction',
    required: true,
  },
  farmerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Farmer',
    required: true,
  },
  targetRateVersionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'RateVersion',
    required: true,
  },
  sourceRateVersionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'RateVersion',
    required: true,
  },
  sourceRate: { type: Number, required: true },
  targetRate: { type: Number, required: true },
  litres: { type: Number, required: true },
  originalPayout: { type: Number, required: true },
  targetPayout: { type: Number, required: true },
  previouslyCredited: { type: Number, default: 0 },
  amount: { type: Number, required: true, min: 0.01 },
  ledgerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Ledger',
    required: true,
  },
}, { timestamps: true });

milkRateAdjustmentSchema.index(
  { cooperativeId: 1, transactionId: 1, targetRateVersionId: 1 },
  { unique: true }
);
milkRateAdjustmentSchema.index({ cooperativeId: 1, farmerId: 1, createdAt: -1 });

module.exports = mongoose.models.MilkRateAdjustment ||
  mongoose.model('MilkRateAdjustment', milkRateAdjustmentSchema);
