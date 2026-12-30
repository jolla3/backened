const mongoose = require('mongoose');

const cooperativeSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  allowNegativeBalances: { type: Boolean, default: false },
  feedClosingDay: {
    type: Number,
    default: 22,
    min: 1,
    max: 28,
  },
  // Effective-dated feed closing-day policy history. Each entry applies from
  // effectiveFrom (Nairobi business date YYYY-MM-DD) inclusive until replaced.
  // Historical sales keep their frozen period snapshot; offline clients can
  // validate a captured policy reference against this history.
  feedClosingDayHistory: [
    {
      closingDay: { type: Number, min: 1, max: 28, required: true },
      effectiveFrom: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
      changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      changedAt: Date,
      note: String,
    },
  ],
  // SMS receipts are enabled by default for every cooperative. An explicit
  // false remains an administrator-controlled opt-out.
  smsEnabled: { type: Boolean, default: true },
  registrationNumber: {
    type: String,
    unique: true,
    trim: true
  },
  // ✅ Keep top-level county for simplicity (we'll also keep location.county for compatibility)
  county: {
    type: String,
    trim: true
  },
  location: {
    county: {
      type: String,
      trim: true
    },
    address: {
      type: String,
      trim: true
    }
  },
  contact: {
    phone: {
      type: String,
      trim: true
    },
    email: {
      type: String,
      lowercase: true,
      trim: true
    },
    manager: {
      type: String,
      trim: true
    }
  },
  // ✅ Add website field
  website: {
    type: String,
    trim: true
  },
  adminId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: false,
    default: null
  },
  senderName: {
    type: String,
    trim: true
  },
  isActive: {
    type: Boolean,
    default: true
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

cooperativeSchema.index({ name: 1 });

const Cooperative = mongoose.models.Cooperative || mongoose.model('Cooperative', cooperativeSchema);
module.exports = Cooperative;