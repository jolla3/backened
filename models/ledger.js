const mongoose = require('mongoose');

const ledgerSchema = new mongoose.Schema({
    cooperativeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Cooperative', required: true, index: true },
    farmerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Farmer', required: true, index: true },
    transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', index: true },
    settlementId: { type: mongoose.Schema.Types.ObjectId, ref: 'Settlement', index: true },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'SettlementBatch', index: true },
    type: {
        type: String,
        enum: [
            'MILK_CREDIT',
            'FEED_DEBIT',
            'FEED_REVERSAL_CREDIT',
            'FEED_CASH_SALE',
            'PAYMENT', 
            'SETTLEMENT',             // ✅ NEW: when settlement is actually paid
            'MANUAL_ADJUSTMENT',
            'BONUS',
            'PENALTY',
            'LOAN',
            'INTEREST',
            'REVERSAL',
        ],
        required: true,
        index: true,
    },
    amount: {
        type: Number,
        required: true,
    },
    runningBalance: {
        type: Number,
        required: true,
    },
    // Monotonic per cooperative + farmer wallet posting ordinal. New rows get
    // the next value inside the guarded farmer transaction. Historical rows
    // intentionally remain without a value and are never rewritten.
    postingSeq: { type: Number, min: 1 },
    description: { type: String },
    reference: { type: String },
    // Original Nairobi business date (YYYY-MM-DD). Posting timestamp orders
    // the live wallet chain; settlement attribution uses this business date
    // where present so late offline sync does not move milk/feed economics.
    businessDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    // Retry-safe key for generated movements (settlements, overrides). Older
    // entries simply omit it; uniqueness is scoped per cooperative.
    idempotencyKey: { type: String },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdBySource: { type: String, enum: ['USER', 'DEVELOPER'], default: 'USER' },
    createdByDeveloperId: { type: String, trim: true },
    metadata: { type: mongoose.Schema.Types.Mixed },
    timestamp: { type: Date, default: Date.now, index: true },
}, { timestamps: true });

// Mongoose 9 pre middleware is synchronous/async; it no longer supplies `next`.
ledgerSchema.pre('validate', function validateLedgerActor() {
    if (this.createdBySource === 'DEVELOPER') {
        if (!this.createdByDeveloperId) this.invalidate('createdByDeveloperId', 'Developer actor is required');
    } else if (!this.createdBy) {
        this.invalidate('createdBy', 'User actor is required');
    }
});

ledgerSchema.index({ cooperativeId: 1, farmerId: 1, timestamp: -1 });
ledgerSchema.index({ cooperativeId: 1, farmerId: 1, postingSeq: 1 }, {
    unique: true,
    partialFilterExpression: { postingSeq: { $type: 'number' } },
});
ledgerSchema.index({ cooperativeId: 1, timestamp: -1 });
ledgerSchema.index({ cooperativeId: 1, type: 1, timestamp: -1 });
ledgerSchema.index(
    { cooperativeId: 1, idempotencyKey: 1 },
    {
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
    }
);

const Ledger = mongoose.models.Ledger || mongoose.model('Ledger', ledgerSchema);
module.exports = Ledger;
