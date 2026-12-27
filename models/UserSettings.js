const mongoose = require('mongoose');

const meterLimitSchema = new mongoose.Schema({
  cmdLimit: { type: Number },
  cmdMaxGauge: { type: Number },
  powerLimit: { type: Number },
  powerMaxGauge: { type: Number },
  pfLimit: { type: Number },
}, { _id: false });

const userSettingsSchema = new mongoose.Schema({
  userEmail: { type: String, required: true, unique: true },
  cmdLimit: { type: Number, default: 150 },
  cmdMaxGauge: { type: Number, default: 250 },
  powerLimit: { type: Number, default: 150 },
  powerMaxGauge: { type: Number, default: 250 },
  pfLimit: { type: Number, default: 0.85 },
  meterLimits: { type: Map, of: meterLimitSchema, default: {} },
  googleRefreshToken: { type: String, default: null },
  isDriveConnected: { type: Boolean, default: false },
  isEmailReportEnabled: { type: Boolean, default: false },
  reportEmail: { type: String, default: null }
});

module.exports = mongoose.model('UserSettings', userSettingsSchema);
