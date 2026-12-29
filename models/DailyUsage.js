const mongoose = require('mongoose');

const hourlyEntrySchema = new mongoose.Schema({
  hour: { type: Number, required: true },
  label: { type: String, required: true },
  kwh: { type: Number, default: 0 },
  kvah: { type: Number, default: 0 },
  avgKw: { type: Number, default: 0 },
  avgKva: { type: Number, default: 0 },
  avgPf: { type: Number, default: 0 },
  sampleCount: { type: Number, default: 0 }
}, { _id: false });

const halfHourSnapshotSchema = new mongoose.Schema({
  slot: { type: Number, required: true }, // 0..48 (30-min intervals: 00:00 .. 24:00)
  label: { type: String, required: true },
  timestamp: { type: Date, default: null },
  kwh: { type: Number, default: 0 },
  kvah: { type: Number, default: 0 }
}, { _id: false });

const dailyUsageSchema = new mongoose.Schema({
  date: { type: Date, required: true }, // Set to the start of the day (00:00:00)
  deviceId: { type: String, required: true },
  totalKWh: { type: Number, required: true, default: 0 },
  totalKVAh: { type: Number, required: true, default: 0 },
  
  maxKVA: { type: Number, default: 0 },
  maxKVATime: { type: Date },
  minKVA: { type: Number, default: 0 },
  minKVATime: { type: Date },
  
  maxKW: { type: Number, default: 0 },
  maxKWTime: { type: Date },
  minKW: { type: Number, default: 0 },
  minKWTime: { type: Date },
  
  avgPF: { type: Number, default: 0 },
  dayShift: {
    kvah: { type: Number, default: 0 },
    kwh: { type: Number, default: 0 }
  },
  nightShift: {
    kvah: { type: Number, default: 0 },
    kwh: { type: Number, default: 0 }
  },
  hourlyBreakdown: { type: [hourlyEntrySchema], default: [] },
  halfHourSnapshots: { type: [halfHourSnapshotSchema], default: [] },
  
  createdAt: { type: Date, default: Date.now }
});

// Compound unique index for date and deviceId
dailyUsageSchema.index({ date: 1, deviceId: 1 }, { unique: true });

module.exports = mongoose.model('DailyUsage', dailyUsageSchema);
