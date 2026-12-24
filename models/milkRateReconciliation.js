const mongoose = require('mongoose');

const rateBreakdownSchema = new mongoose.Schema({
  sourceRateVersionId: { type: mongoose.Schema.Types.ObjectId, ref: 'RateVersion' },
  sourceRate: { type: Number, required: true },
  transactionCount: { type: Number, default: 0 },
  farmerCount: { type: Number, default: 0 },
  litres: { type: Number, default: 0 },
  originalPayout: { type: Number, default: 0 },
  targetPayout: { type: Number, default: 0 },
  previouslyCredited: { type: Number, default: 0 },
  amountToCredit: { type: Number, default: 0 },
}, { _id: false });

const reconciliationSchema = new mongoose.Schema({
  cooperativeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cooperative',
    required: true,
    index: true,
  },
  targetRateVersionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'RateVersion',
    required: true,
    index: true,
  },
  targetRate: { type: Number, required: true },
  targetEffectiveDate: { type: Date },
  collectionStartDate: { type: String, required: true },
  collectionEndDate: { type: String, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  previewHash: { type: String, required: true },
  previewSummary: {
    transactionCount: { type: Number, default: 0 },
    underpaidTransactionCount: { type: Number, default: 0 },
    eligibleTransactionCount: { type: Number, default: 0 },
    farmerCount: { type: Number, default: 0 },
    totalLitres: { type: Number, default: 0 },
    originalPayout: { type: Number, default: 0 },
    targetPayout: { type: Number, default: 0 },
    previouslyCredited: { type: Number, default: 0 },
    amountToCredit: { type: Number, default: 0 },
    excludedMissingRateCount: { type: Number, default: 0 },
    excludedInvalidTransactionCount: { type: Number, default: 0 },
    excludedMissingFarmerCount: { type: Number, default: 0 },
    skippedRateNotHigherCount: { type: Number, default: 0 },
    alreadyFullyCreditedCount: { type: Number, default: 0 },
    sourceRateBreakdown: { type: [rateBreakdownSchema], default: [] },
  },
  appliedSummary: {
    processedFarmerCount: { type: Number, default: 0 },
    skippedFarmerCount: { type: Number, default: 0 },
    failedFarmerCount: { type: Number, default: 0 },
    adjustedTransactionCount: { type: Number, default: 0 },
    litres: { type: Number, default: 0 },
    amountCredited: { type: Number, default: 0 },
  },
  lastError: { type: String, trim: true, maxlength: 1000 },
  failedGroups: {
    type: [{
      farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer' },
      message: { type: String },
    }],
    default: [],
  },
  status: {
    type: String,
    enum: ['PREVIEWED', 'APPLYING', 'COMPLETED', 'PARTIAL', 'FAILED', 'STALE'],
    default: 'PREVIEWED',
    index: true,
  },
  createdByDeveloperId: { type: String, required: true },
  appliedByDeveloperId: { type: String },
  ipAddress: { type: String },
  userAgent: { type: String },
  appliedAt: { type: Date },
  finishedAt: { type: Date },
}, { timestamps: true });

reconciliationSchema.index({ cooperativeId: 1, createdAt: -1 });
reconciliationSchema.index({ targetRateVersionId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.models.MilkRateReconciliation ||
  mongoose.model('MilkRateReconciliation', reconciliationSchema);
