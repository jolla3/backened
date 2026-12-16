const mongoose = require('mongoose');

const rowSchema = new mongoose.Schema(
  {
    rowNumber: { type: Number, required: true },
    status: {
      type: String,
      enum: ['new', 'existing', 'duplicate', 'invalid', 'review'],
      required: true,
    },
    action: { type: String, enum: ['create', 'skip', 'update_bank'], default: 'skip' },
    farmerCode: { type: String, trim: true },
    name: { type: String, trim: true },
    phone: { type: String, trim: true },
    location: { type: String, trim: true },
    branchId: { type: String, trim: true },
    zoneName: { type: String, trim: true },
    bankName: { type: String, trim: true },
    accountNumber: { type: String, trim: true },
    active: { type: Boolean, default: true },
    rowErrors: { type: [{ field: String, code: String, message: String }], default: [] },
    rowWarnings: { type: [{ field: String, code: String, message: String }], default: [] },
    conflicts: {
      type: [{ field: String, existing: String, incoming: String }],
      default: [],
    },
    existingFarmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer' },
    existing: { type: mongoose.Schema.Types.Mixed, default: null },
    result: {
      type: String,
      enum: ['created', 'skipped_existing', 'updated_bank', 'failed', 'skipped_invalid'],
    },
    resultMessage: { type: String },
  },
  { _id: false }
);

const importJobSchema = new mongoose.Schema(
  {
    cooperativeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Cooperative',
      required: true,
      index: true,
    },
    type: { type: String, enum: ['farmers'], required: true, index: true },
    status: {
      type: String,
      enum: ['previewed', 'committed', 'failed'],
      default: 'previewed',
      index: true,
    },
    fileName: { type: String, required: true, trim: true },
    fileSize: { type: Number, default: 0 },
    source: { type: String, enum: ['xlsx', 'csv'], required: true },
    mapping: { type: mongoose.Schema.Types.Mixed, default: {} },
    detectedMapping: { type: mongoose.Schema.Types.Mixed, default: {} },
    headers: { type: [String], default: [] },
    unknownColumns: { type: [String], default: [] },
    rows: { type: [rowSchema], default: [] },
    summary: { type: mongoose.Schema.Types.Mixed, default: {} },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    committedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    committedAt: { type: Date },
    idempotencyKey: { type: String, trim: true },
  },
  { timestamps: true }
);

importJobSchema.index(
  { cooperativeId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
  }
);
importJobSchema.index({ cooperativeId: 1, createdAt: -1 });

const ImportJob =
  mongoose.models.ImportJob || mongoose.model('ImportJob', importJobSchema);

module.exports = ImportJob;
