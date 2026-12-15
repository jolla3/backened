const mongoose = require('mongoose');

const DEVICE_STATUSES = [
  'registered',
  'pending_approval',
  'approved',
  'active',
  'stale',
  'revoked',
];

const deviceSchema = new mongoose.Schema({
  uuid: { type: String, required: true, unique: true, index: true },
  hardware_id: { type: String, default: null },
  deviceName: { type: String, default: null },
  osBuildId: { type: String, default: null },
  platform: { type: String, enum: ['android', 'ios', 'windows', 'web', 'unknown'], default: 'unknown' },
  deviceModel: { type: String, default: null },
  manufacturer: { type: String, default: null },
  androidVersion: { type: String, default: null },
  approved: { type: Boolean, default: false },
  revoked: { type: Boolean, default: false },
  status: { type: String, enum: DEVICE_STATUSES, default: 'pending_approval', index: true },
  revoked_timestamp: { type: Date, default: null },
  last_seen: { type: Date, default: Date.now },
  last_heartbeat_at: { type: Date, default: null },
  last_sync_at: { type: Date, default: null },
  cooperativeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Cooperative', required: true, index: true },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now },
});

deviceSchema.index({ cooperativeId: 1, status: 1 });
deviceSchema.index({ cooperativeId: 1, last_seen: -1 });

deviceSchema.pre('save', function (next) {
  this.updated_at = new Date();
  if (this.revoked) this.status = 'revoked';
  else if (this.approved && ['registered', 'pending_approval', 'approved'].includes(this.status)) {
    this.status = 'approved';
  } else if (!this.approved && !this.revoked && this.status === 'approved') {
    this.status = 'pending_approval';
  }
  next();
});

// ✅ Guard against OverwriteModelError
const Device = mongoose.models.Device || mongoose.model('Device', deviceSchema);

module.exports = Device;
module.exports.DEVICE_STATUSES = DEVICE_STATUSES;
