const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema({
  deviceId: { type: String, default: 'RICE_MILL_001', index: true },
  userEmail: { type: String, required: true, index: true },
  title: { type: String, required: true },
  message: { type: String, required: true },
  type: { type: String, enum: ['CMD', 'POWER', 'PF', 'INFO', 'TEST', 'POWER_OFF', 'TRIP'], default: 'INFO' },
  timestamp: { type: Date, default: Date.now },
  startTime: { type: Date },
  endTime: { type: Date, default: null },
  durationSeconds: { type: Number, default: null },
  isActive: { type: Boolean, default: false },
  read: { type: Boolean, default: false }
});

notificationSchema.index({ userEmail: 1, timestamp: -1 });
notificationSchema.index({ deviceId: 1, type: 1, userEmail: 1, isActive: 1 });

module.exports = mongoose.model('Notification', notificationSchema);
