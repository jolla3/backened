const mongoose = require('mongoose');

const counterSchema = new mongoose.Schema({
  _id: {
    type: String,
    required: true,
  },
  sequence: {
    type: Number,
    default: 0,
  },
  // Optional expiry for short-lived distributed counters (e.g. SMS rate
  // windows). Permanent counters simply omit it.
  expiresAt: {
    type: Date,
  },
});

counterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);
module.exports = Counter;