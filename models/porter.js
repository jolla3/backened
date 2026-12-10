const mongoose = require('mongoose');

const porterSchema = new mongoose.Schema({
  name: {
    type: String,
    trim: true
  },
 role: { type: String, enum: ['porter'], default: 'porter' },
 
  phone: {
    type: String,
    trim: true,
    // Global uniqueness is required by the existing phone+PIN login contract,
    // which does not receive a cooperative identifier.
    unique: true
  },
  pin: {
    type: String,
    trim: true,
    // PINs are stored hashed and are not globally unique.
    select: false
  },
  branch_id: {
    type: String,
    trim: true
  },
  location: {
    type: String,
    trim: true
  },
  zones: [{
    type: String,
    required: true
  }],
  cooperativeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cooperative',
    required: true,
    index: true  // ✅ This creates the index
  },
  assigned_device_id: {
    type: String,
    default: null
  },
  totals: {
    litresCollected: {
      type: Number,
      default: 0
    },
    transactionsCount: {
      type: Number,
      default: 0
    },
    monthlyEarnings: {
      type: Number,
      default: 0
    }
  },
  isActive: {
    type: Boolean,
    default: true
  },
  tokenVersion: {
    type: Number,
    default: 0
  },
  failedLoginAttempts: {
    type: Number,
    default: 0
  },
  lockUntil: {
    type: Date,
    default: null
  },
  deletedAt: {
    type: Date,
    default: null
  },
  lastLogin: {
    type: Date,
    default: null
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

// ✅ Only add indexes that are NOT already created by field definitions
porterSchema.index({ cooperativeId: 1, branch_id: 1 });
porterSchema.index({ cooperativeId: 1, isActive: 1 });

const Porter = mongoose.models.Porter || mongoose.model('Porter', porterSchema);
module.exports = Porter;

// module.exports = mongoose.model('Porter', porterSchema);