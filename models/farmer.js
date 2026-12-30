const mongoose = require('mongoose');

const farmerSchema = new mongoose.Schema({
  farmer_code: {
    type: String,
    trim: true
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  phone: {
    type: String,
    trim: true
  },
  branch_id: {
    type: String,
    trim: true
  },
  location: {
    type: String,
    trim: true
  },
  cooperativeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Cooperative',
    required: true,
    index: true
  },
  isActive: {
    type: Boolean,
    default: true
  },
  currentBalance: {
    type: Number,
    default: 0
  },
  lastLedgerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Ledger'
  },
  // Last wallet posting ordinal assigned to this farmer. On legacy farmers
  // missing this field the first new posting initializes from the highest
  // existing Ledger.postingSeq (or 1 when none exists).
  lastPostingSeq: {
    type: Number,
    default: 0,
    min: 0,
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  zoneId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Zone',
    index: true,
  },
  zoneName: { type: String, trim: true },

  // Optional bank details for monthly bank payment Excel
  bankName: {
    type: String,
    trim: true,
  },
  accountNumber: {
    type: String,
    trim: true,
  },
});

farmerSchema.index({ cooperativeId: 1, currentBalance: 1 });
// Farmer codes must be unique within a cooperative. Sparse/partial so farmers
// without a code do not collide with each other.
farmerSchema.index(
  { cooperativeId: 1, farmer_code: 1 },
  { unique: true, partialFilterExpression: { farmer_code: { $type: 'string', $gt: '' } } }
);

// ✅ Guard against OverwriteModelError
const Farmer = mongoose.models.Farmer || mongoose.model('Farmer', farmerSchema);

module.exports = Farmer;