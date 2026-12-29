require('dotenv').config();
const zlib = require('zlib');
const express = require('express');
const mongoose = require('mongoose');
const mqtt = require('mqtt');
const cors = require('cors');
const cron = require('node-cron');
const http = require('http');
const { Server } = require('socket.io');

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('🔥 Uncaught Exception:', err);
});

const MeterData = require('./models/MeterData');
const DailyUsage = require('./models/DailyUsage');
const UserSettings = require('./models/UserSettings');
const Notification = require('./models/Notification');
const DeviceToken = require('./models/DeviceToken');
const User = require('./models/User');
const Device = require('./models/Device');
const CapacitorState = require('./models/CapacitorState');
const admin = require('firebase-admin');

// Routes
const userRoutes = require('./routes/userRoutes');
const emailReportRoutes = require('./routes/emailReportRoutes');
const { processDailyEmailExport } = require('./services/emailService');
const { computeHourlyDeviceBreakdown, computeHalfHourSnapshots } = require('./services/reportService');
const { verifyToken } = require('./middleware/auth');

// IST Timezone Utilities (Asia/Kolkata / UTC+5:30)
function getISTMidnight(date = new Date()) {
  const istDateStr = new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return new Date(`${istDateStr}T00:00:00+05:30`);
}

function getISTEndOfDay(date = new Date()) {
  const istDateStr = new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return new Date(`${istDateStr}T23:59:59.999+05:30`);
}

function getISTStartOfMonth(date = new Date()) {
  const istDateStr = new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const [year, month] = istDateStr.split('-');
  return new Date(`${year}-${month}-01T00:00:00+05:30`);
}

function getISTHour(date) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    hour12: false
  });
  return parseInt(formatter.format(new Date(date)), 10) % 24;
}

function formatISTDateTime(date) {
  return new Date(date).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
}

// Initialize Firebase Admin
try {
  const serviceAccount = require('./service_account_key.json');
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
  console.log('🔥 Firebase Admin initialized');
} catch (err) {
  console.error('❌ Firebase Admin initialization error:', err.message);
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(cors());
app.use(express.json());

// Lightweight zero-dependency gzip compression for JSON payloads > 1 KB
app.use((req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const accept = req.headers['accept-encoding'] || '';
    if (!accept.includes('gzip') || body === undefined) {
      return origJson(body);
    }
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr.length < 1024) {
        return origJson(body);
      }
      zlib.gzip(jsonStr, (err, compressed) => {
        if (err || res.headersSent) {
          return origJson(body);
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.send(compressed);
      });
    } catch (_) {
      return origJson(body);
    }
  };
  next();
});

// Bounded in-memory response micro-cache + in-flight deduplication for heavy endpoints
const responseCache = new Map();
const inFlightCache = new Map();
async function getCached(key, ttlMs, loader) {
  const now = Date.now();
  const cached = responseCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  if (inFlightCache.has(key)) {
    return inFlightCache.get(key);
  }
  const promise = (async () => {
    try {
      const value = await loader();
      if (responseCache.size >= 250) {
        const oldestKey = responseCache.keys().next().value;
        if (oldestKey !== undefined) responseCache.delete(oldestKey);
      }
      responseCache.set(key, { value, expiresAt: Date.now() + ttlMs });
      return value;
    } finally {
      inFlightCache.delete(key);
    }
  })();
  inFlightCache.set(key, promise);
  return promise;
}

// Mount Routes
app.use('/api/users', userRoutes);
app.use('/api/email-reports', emailReportRoutes);

// Root Health Check
app.get('/', (req, res) => res.json({ status: 'ok', message: 'Rice Mill Server is running' }));

// Socket.io Connection Logic
io.on('connection', (socket) => {
  // console.log('🔌 New client connected via WebSocket:', socket.id);
  
  // Clients can join rooms based on device IDs they are authorized to view
  socket.on('joinDeviceRoom', (deviceId) => {
    socket.join(deviceId);
    // console.log(`Client ${socket.id} joined room: ${deviceId}`);
  });

  socket.on('disconnect', () => {
    // console.log('❌ Client disconnected:', socket.id);
  });
});

// MongoDB Connection
// Defaulting to a local MongoDB instance for development
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ricemill';
mongoose.connect(process.env.MONGODB_URI || MONGO_URI, {
  maxPoolSize: 10,
  minPoolSize: 1,
  serverSelectionTimeoutMS: 5000
})
  .then(async () => {
    console.log('MongoDB connected');
    try {
      // Cleanup bad records that might break today's consumption logic (preserve dual-meter Meter 2 records even when TotalWh1 starts at 0)
      const result = await MeterData.deleteMany({
        deviceId: { $not: /__M2$/ },
        meterId: { $ne: 2 },
        $or: [{ KWH: 0 }, { KWH: null }, { KWH: { $exists: false } }]
      });
      if (result.deletedCount > 0) {
        console.log(`🧹 Cleaned up ${result.deletedCount} invalid MeterData records`);
      }

      // Normalize historical Meter 2 (__M2) Wh/VAh values previously saved without /1000 scaling
      const m2KwhFixed = await MeterData.collection.updateMany(
        { deviceId: /__M2$/, KWH: { $gt: 500000 } },
        [{ $set: { KWH: { $divide: ['$KWH', 1000] } } }]
      );
      const m2KvahFixed = await MeterData.collection.updateMany(
        { deviceId: /__M2$/, KVAH: { $gt: 500000 } },
        [{ $set: { KVAH: { $divide: ['$KVAH', 1000] } } }]
      );
      const m2DailyFixed = await DailyUsage.collection.updateMany(
        {
          deviceId: /__M2$/,
          m2WhScaled: { $ne: true },
          $or: [{ totalKWh: { $gt: 50000 } }, { totalKVAh: { $gt: 50000 } }]
        },
        [
          {
            $set: {
              _scaledKWh: {
                $cond: [{ $gt: ['$totalKWh', 50000] }, { $divide: ['$totalKWh', 1000] }, '$totalKWh']
              },
              _scaledKVAh: {
                $cond: [{ $gt: ['$totalKVAh', 50000] }, { $divide: ['$totalKVAh', 1000] }, '$totalKVAh']
              }
            }
          },
          {
            $set: {
              totalKWh: { $cond: [{ $gt: ['$_scaledKWh', 10000] }, 0, '$_scaledKWh'] },
              totalKVAh: { $cond: [{ $gt: ['$_scaledKVAh', 10000] }, 0, '$_scaledKVAh'] },
              m2WhScaled: true
            }
          },
          { $unset: ['_scaledKWh', '_scaledKVAh'] }
        ]
      );
      // Clear any corrupted Meter 2 daily energy outlier (>10,000 kWh/kVAh in a single day) from earlier rollover bugs
      const m2CorruptDailyCleared = await DailyUsage.collection.updateMany(
        {
          deviceId: /__M2$/,
          $or: [{ totalKWh: { $gt: 10000 } }, { totalKVAh: { $gt: 10000 } }]
        },
        { $set: { totalKWh: 0, totalKVAh: 0, m2WhScaled: true } }
      );
      const m2FixedTotal =
        (m2KwhFixed.modifiedCount || 0) +
        (m2KvahFixed.modifiedCount || 0) +
        (m2DailyFixed.modifiedCount || 0) +
        (m2CorruptDailyCleared.modifiedCount || 0);
      if (m2FixedTotal > 0) {
        console.log(`🔧 Normalized ${m2FixedTotal} unscaled Meter 2 Wh/VAh entries to kWh/kVAh`);
      }

      // Remove inconsistent 27/12/2026 DailyUsage data from database
      const dec27Start = getISTMidnight('2026-12-27');
      const dec27Deleted = await DailyUsage.deleteMany({ date: dec27Start });
      if ((dec27Deleted.deletedCount || 0) > 0) {
        console.log(`🧹 Removed ${dec27Deleted.deletedCount} inconsistent DailyUsage record(s) for 2026-12-27`);
      }

      // Seed demo/illustration MS devices and assign them to users who have 864180055652585
      const demoMsDevices = [
        { deviceId: '864180055652585', deviceName: 'VISHNU Society', deviceType: 'MS' },
        { deviceId: '864180055652586', deviceName: 'Dr. BV Raju Foundation', deviceType: 'MS' },
        { deviceId: '864180055652587', deviceName: 'VISHNU Phase-4', deviceType: 'MS' },
        { deviceId: '864180055652588', deviceName: 'VISHNU South Campus(Yenamadurru)', deviceType: 'MS' }
      ];
      for (const dev of demoMsDevices) {
        await Device.updateOne(
          { deviceId: dev.deviceId },
          { $set: { deviceName: dev.deviceName, deviceType: dev.deviceType } },
          { upsert: true }
        );
      }
      await User.updateMany(
        { assignedDevices: '864180055652585' },
        { $addToSet: { assignedDevices: { $each: ['864180055652586', '864180055652587', '864180055652588'] } } }
      );

      // Remove early mixed /1000 transition records for MS device 864180055652585 (<100000) so deltas stay consistent
      const msMixedCleanup = await MeterData.deleteMany({
        deviceId: '864180055652585',
        $or: [
          { KWH: { $lt: 100000 } },
          { KVAH: { $lt: 100000 } },
          { KWH: null },
          { KVAH: null }
        ]
      });
      if (msMixedCleanup.deletedCount > 0) {
        console.log(`🧹 Cleaned up ${msMixedCleanup.deletedCount} mixed-scale MS transition records for 864180055652585`);
      }

      // Repair records previously stored +5h30m ahead when EC2 UTC parsed naive IST timestamps as UTC
      const futureCutoff = new Date(Date.now() + 2 * 60 * 1000);
      const futureDocs = await MeterData.find({ timestamp: { $gt: futureCutoff } })
        .select('_id timestamp')
        .lean();
      if (futureDocs.length > 0) {
        await MeterData.bulkWrite(
          futureDocs.map(doc => ({
            updateOne: {
              filter: { _id: doc._id },
              update: { $set: { timestamp: new Date(new Date(doc.timestamp).getTime() - 330 * 60 * 1000) } }
            }
          }))
        );
        console.log(`🕒 Shifted ${futureDocs.length} future UTC-misinterpreted MeterData timestamps back by 5h30m to IST`);
      }
      // Set default PF limit to 0.85 for all users who have the old default (0.90) or haven't set one
      await UserSettings.updateMany(
        { $or: [{ pfLimit: 0.90 }, { pfLimit: { $exists: false } }] }, 
        { $set: { pfLimit: 0.85 } }
      );

      // Self-heal: Trim assignedDevices for all users to prevent trailing space issues
      const User = require('./models/User');
      const allUsers = await User.find({});
      for (const u of allUsers) {
        if (u.assignedDevices && u.assignedDevices.length > 0) {
          const trimmedDevices = u.assignedDevices.map(d => d.trim()).filter(d => d.length > 0);
          const isChanged = JSON.stringify(u.assignedDevices) !== JSON.stringify(trimmedDevices);
          if (isChanged) {
            u.assignedDevices = trimmedDevices;
            await u.save();
            console.log(`✅ [Self-Heal] Trimmed assignedDevices for user ${u.email}:`, trimmedDevices);
          }
        }
      }
      await initDeviceStatuses();
    } catch (e) {
      console.log('⚠️  Note: Cleanup or migration failed:', e.message);
    }
  })
  .catch(err => console.error('MongoDB connection error:', err));

// MQTT Setup
const MQTT_BROKER = 'mqtt://13.233.76.8:1883';
const MQTT_TOPICS = ['EMS1/data', 'EMS/+/data', 'APFC1/data', 'APFCtst/data', 'APFC/+/data', 'MS1/data', 'MS/+/data'];

// Temporary demo aliasing: these 3 illustration devices mirror 864180055652585 until real hardware IDs are assigned
const DEMO_DEVICE_ALIAS = {
  '864180055652586': '864180055652585',
  '864180055652587': '864180055652585',
  '864180055652588': '864180055652585'
};
function resolveSourceDeviceId(deviceId) {
  if (!deviceId) return deviceId;
  const trimmed = String(deviceId).trim();
  return DEMO_DEVICE_ALIAS[trimmed] || trimmed;
}
const mqttClient = mqtt.connect(MQTT_BROKER, {
  reconnectPeriod: 5000,
  keepalive: 60
});

mqttClient.on('error', (err) => {
  console.error('❌ MQTT Client Error:', err.message);
});

mqttClient.on('connect', () => {
  console.log('✅ Connected to MQTT Broker:', MQTT_BROKER);
  mqttClient.subscribe(MQTT_TOPICS, (err) => {
    if (err) console.error('❌ MQTT Subscribe error:', err);
    else console.log('📁 Subscribed to topics:', MQTT_TOPICS);
  });
});

// Throttle control & hot-path caches (drastically reduces MongoDB load on t2.small)
const lastSaveTimes = new Map();
const SAVE_INTERVAL = 60 * 1000; // 1 minute
const deviceStatuses = new Map(); // Track online/offline status
const deviceTrippedStates = new Map(); // Track power-off/trip state: alert ONCE per trip until power recovers
const lastOnlineTimes = new Map(); // Track last known active online timestamp
const offlineSinceTimes = new Map(); // Track exact timestamp when power went off / device went offline
const knownMeter2Devices = new Set(); // Track devices with Meter 2 without repeated DB exists()
const capacitorStatesCache = new Map(); // deviceId -> { S1: { status, lastChanged }, ... }
const deviceMetaCache = new Map(); // deviceId -> { data, expiresAt }
const usersByDeviceCache = new Map(); // baseDeviceId -> { users, expiresAt }
const userSettingsCache = new Map(); // normalizedEmail -> { settings, expiresAt }
const checkedStaleRecoveryKeys = new Set(); // Check lingering DB active alerts once per key
const msLastProcessedTimes = new Map(); // deviceId -> last processed timestamp for 1 msg / 5 sec MS throttling
const MS_THROTTLE_MS = 5000;

async function getDeviceMetaCached(deviceId) {
  const now = Date.now();
  const cached = deviceMetaCache.get(deviceId);
  if (cached && cached.expiresAt > now) return cached.data;
  const data = await Device.findOne({ deviceId }).select('capacitorCount deviceType').lean();
  deviceMetaCache.set(deviceId, { data, expiresAt: now + 5 * 60 * 1000 });
  return data;
}

async function getCapacitorStatesCached(deviceId) {
  if (capacitorStatesCache.has(deviceId)) {
    return capacitorStatesCache.get(deviceId);
  }
  const existingCaps = await CapacitorState.find({ deviceId }).select('capacitorKey status lastChanged').lean();
  const map = {};
  for (const doc of existingCaps) {
    map[doc.capacitorKey] = {
      status: doc.status,
      lastChanged: doc.lastChanged
    };
  }
  capacitorStatesCache.set(deviceId, map);
  return map;
}

async function getUsersWithDeviceCached(baseDeviceId) {
  const now = Date.now();
  const cached = usersByDeviceCache.get(baseDeviceId);
  if (cached && cached.expiresAt > now) return cached.users;
  const users = await User.find({ assignedDevices: baseDeviceId }).select('email').lean();
  usersByDeviceCache.set(baseDeviceId, { users, expiresAt: now + 60 * 1000 });
  return users;
}

async function getUserSettingsCached(email) {
  const normalized = email.toLowerCase();
  const now = Date.now();
  const cached = userSettingsCache.get(normalized);
  if (cached && cached.expiresAt > now) return cached.settings;
  let settings = await UserSettings.findOne({ userEmail: email }).lean();
  if (!settings) {
    settings = await new UserSettings({ userEmail: email }).save();
    settings = settings.toObject();
  }
  userSettingsCache.set(normalized, { settings, expiresAt: now + 60 * 1000 });
  return settings;
}

const METER2_SUFFIX = '__M2';
const isMeter2Id = (id) => typeof id === 'string' && id.endsWith(METER2_SUFFIX);
const getBaseDeviceId = (id) => (isMeter2Id(id) ? id.slice(0, -METER2_SUFFIX.length) : id);
const getMeter2DeviceId = (id) => `${getBaseDeviceId(id)}${METER2_SUFFIX}`;
const getDisplayDeviceLabel = (id) => (isMeter2Id(id) ? `${getBaseDeviceId(id)} (Meter 2)` : id);

// Initialize device status and power-off history on startup
async function initDeviceStatuses() {
  try {
    const devices = await MeterData.distinct('deviceId');
    for (const dId of devices) {
      if (isMeter2Id(dId)) {
        knownMeter2Devices.add(getBaseDeviceId(dId));
      }

      const lastOnlineDoc = await MeterData.findOne({
        deviceId: dId,
        status: { $ne: 'offline' },
        errorCode: { $ne: 226 }
      }).sort({ timestamp: -1 }).lean();

      if (lastOnlineDoc) {
        lastOnlineTimes.set(dId, new Date(lastOnlineDoc.timestamp));
      }

      const latestDoc = await MeterData.findOne({ deviceId: dId }).sort({ timestamp: -1 }).lean();
      if (latestDoc && (latestDoc.status === 'offline' || latestDoc.errorCode === 226)) {
        deviceStatuses.set(dId, 'offline');
        const powerOffTime = lastOnlineDoc ? new Date(lastOnlineDoc.timestamp) : new Date(latestDoc.timestamp);
        offlineSinceTimes.set(dId, powerOffTime);
      } else if (latestDoc) {
        const timeDiff = Date.now() - new Date(latestDoc.timestamp).getTime();
        if (timeDiff > 45000) {
          deviceStatuses.set(dId, 'offline');
          offlineSinceTimes.set(dId, new Date(latestDoc.timestamp));
        } else {
          deviceStatuses.set(dId, 'online');
        }
      }
    }
    console.log(`📡 [Status Tracker] Initialized states for ${devices.length} devices (IST Timezone Active)`);
  } catch (e) {
    console.log('⚠️ Error initializing device statuses:', e.message);
  }
}

// Background Monitor: Detect silent offline (power cut where device sends nothing)
let isCheckingSilentOffline = false;
setInterval(async () => {
  if (isCheckingSilentOffline) return;
  isCheckingSilentOffline = true;
  try {
    const now = Date.now();
    for (const [deviceId, lastOnline] of lastOnlineTimes.entries()) {
      if (now - lastOnline.getTime() > 45000) {
        if (deviceStatuses.get(deviceId) !== 'offline') {
          deviceStatuses.set(deviceId, 'offline');
          offlineSinceTimes.set(deviceId, lastOnline);
          console.log(`📡 [STATUS] Device ${deviceId} silently went OFFLINE (Power lost at ${lastOnline.toISOString()}, IST: ${formatISTDateTime(lastOnline)})`);
          await closeActiveBreachesForDevice(deviceId, lastOnline);

          io.to(deviceId).emit('meterData', {
            deviceId,
            status: 'offline',
            timestamp: lastOnline,
            errorMessage: 'Device Communication Lost / Power Off'
          });
        }
      }
    }
  } catch (err) {
    console.error('⚠️ Silent offline monitor error:', err.message);
  } finally {
    isCheckingSilentOffline = false;
  }
}, 15000);

// Consecutive breach counters to prevent transient spikes
// Key structure: `${userEmail}_${deviceId}_${alertType}`
const consecutiveBreachCounts = {};
const breachCandidateStartTimes = new Map();
const activeBreachSessions = new Map(); // key -> { notificationId, startTime }

function formatBreachDuration(durationSeconds) {
  const secs = Math.max(0, Math.round(durationSeconds));
  const hrs = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const remSecs = secs % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${remSecs}s`;
  if (mins > 0) return `${mins}m ${remSecs}s`;
  return `${remSecs}s`;
}

async function closeActiveBreachesForDevice(targetDeviceId, stopTime) {
  const normalizedTarget = String(targetDeviceId);
  const end = stopTime instanceof Date && !Number.isNaN(stopTime.getTime()) ? stopTime : new Date();

  for (const [key, session] of Array.from(activeBreachSessions.entries())) {
    if (key.includes(`_${normalizedTarget}_`)) {
      const durationSeconds = Math.max(0, Math.round((end.getTime() - session.startTime.getTime()) / 1000));
      try {
        await Notification.findByIdAndUpdate(session.notificationId, {
          $set: { endTime: end, durationSeconds, isActive: false }
        });
      } catch (e) {
        console.error('⚠️ Error closing breach session:', e.message);
      }
      activeBreachSessions.delete(key);
    }
  }

  for (const key of Array.from(breachCandidateStartTimes.keys())) {
    if (key.includes(`_${normalizedTarget}_`)) {
      breachCandidateStartTimes.delete(key);
    }
  }

  // Also close any leftover active DB breach records from before a server restart
  try {
    const staleOpen = await Notification.find({
      deviceId: normalizedTarget,
      type: { $in: ['CMD', 'POWER', 'PF'] },
      isActive: true
    }).lean();
    for (const doc of staleOpen) {
      const start = new Date(doc.startTime || doc.timestamp || end);
      const durationSeconds = Math.max(0, Math.round((end.getTime() - start.getTime()) / 1000));
      await Notification.findByIdAndUpdate(doc._id, {
        $set: { endTime: end, durationSeconds, isActive: false }
      });
    }
  } catch (e) {
    console.error('⚠️ Error closing stale DB breaches:', e.message);
  }
}

function resolveMeterSettings(settings, deviceId) {
  const base = {
    cmdLimit: settings && settings.cmdLimit != null ? Number(settings.cmdLimit) : 150,
    cmdMaxGauge: settings && settings.cmdMaxGauge != null ? Number(settings.cmdMaxGauge) : 250,
    powerLimit: settings && settings.powerLimit != null ? Number(settings.powerLimit) : 150,
    powerMaxGauge: settings && settings.powerMaxGauge != null ? Number(settings.powerMaxGauge) : 250,
    pfLimit: settings && settings.pfLimit != null ? Number(settings.pfLimit) : 0.85,
  };
  if (!deviceId || !settings || !settings.meterLimits) return base;
  const perMeter = settings.meterLimits instanceof Map
    ? settings.meterLimits.get(deviceId)
    : settings.meterLimits[deviceId];
  if (!perMeter) return base;
  return {
    cmdLimit: perMeter.cmdLimit != null ? Number(perMeter.cmdLimit) : base.cmdLimit,
    cmdMaxGauge: perMeter.cmdMaxGauge != null ? Number(perMeter.cmdMaxGauge) : base.cmdMaxGauge,
    powerLimit: perMeter.powerLimit != null ? Number(perMeter.powerLimit) : base.powerLimit,
    powerMaxGauge: perMeter.powerMaxGauge != null ? Number(perMeter.powerMaxGauge) : base.powerMaxGauge,
    pfLimit: perMeter.pfLimit != null ? Number(perMeter.pfLimit) : base.pfLimit,
  };
}

async function evaluateAndSendLimitAlerts(targetDeviceId, baseDeviceId, targetPayload) {
  const usersWithAccess = await getUsersWithDeviceCached(baseDeviceId);
  const displayLabel = getDisplayDeviceLabel(targetDeviceId);
  const eventTime = targetPayload.timestamp instanceof Date && !Number.isNaN(targetPayload.timestamp.getTime())
    ? targetPayload.timestamp
    : new Date();

  for (const user of usersWithAccess) {
    const normalizedEmail = user.email.toLowerCase();
    const settings = await getUserSettingsCached(user.email);
    const meterSettings = resolveMeterSettings(settings, targetDeviceId);

    const pfVal = targetPayload.PF != null ? Number(targetPayload.PF) : null;
    const pfLimitVal = meterSettings.pfLimit;
    const kvaVal = targetPayload.KVA != null ? Number(targetPayload.KVA) : null;
    const kwVal = targetPayload.KW != null ? Number(targetPayload.KW) : null;
    const cmdLimitVal = meterSettings.cmdLimit;
    const powerLimitVal = meterSettings.powerLimit;

    const alertsToCheck = [
      {
        type: 'CMD',
        isBreached: Boolean(kvaVal != null && cmdLimitVal != null && kvaVal > cmdLimitVal),
        msg: `[${displayLabel}] CMD Alert: Current kVA (${kvaVal}) exceeded limit (${cmdLimitVal})!`
      },
      {
        type: 'POWER',
        isBreached: Boolean(kwVal != null && powerLimitVal != null && Math.abs(kwVal) > powerLimitVal),
        msg: `[${displayLabel}] POWER Alert: Current kW (${kwVal}) exceeded limit (${powerLimitVal})!`
      },
      {
        type: 'PF',
        isBreached: Boolean(kvaVal != null && kvaVal >= 10 && kwVal != null && kwVal >= 10 && pfVal != null && pfLimitVal != null && pfVal < pfLimitVal),
        msg: `[${displayLabel}] PF Alert: Current PF (${pfVal != null ? pfVal.toFixed(3) : 'N/A'}) fell below limit (${pfLimitVal != null ? pfLimitVal.toFixed(2) : 'N/A'})!`
      }
    ];

    const alerts = [];

    for (const alertCheck of alertsToCheck) {
      const key = `${normalizedEmail}_${targetDeviceId}_${alertCheck.type}`;

      if (alertCheck.isBreached) {
        if (!breachCandidateStartTimes.has(key)) {
          breachCandidateStartTimes.set(key, eventTime);
        }
        consecutiveBreachCounts[key] = (consecutiveBreachCounts[key] || 0) + 1;

        // Trigger alert once threshold persists for 7 consecutive readings and no open breach session exists
        if (consecutiveBreachCounts[key] === 7) {
          if (!activeBreachSessions.has(key)) {
            const breachStart = breachCandidateStartTimes.get(key) || eventTime;
            alerts.push({ type: alertCheck.type, msg: alertCheck.msg, key, startTime: breachStart });
          }
          consecutiveBreachCounts[key] = 0;
        }
      } else {
        consecutiveBreachCounts[key] = 0;
        breachCandidateStartTimes.delete(key);

        if (activeBreachSessions.has(key)) {
          const session = activeBreachSessions.get(key);
          const durationSeconds = Math.max(0, Math.round((eventTime.getTime() - session.startTime.getTime()) / 1000));
          await Notification.findByIdAndUpdate(session.notificationId, {
            $set: {
              endTime: eventTime,
              durationSeconds,
              isActive: false
            }
          });
          activeBreachSessions.delete(key);
          console.log(`✅ [Breach Stopped] ${key} duration=${formatBreachDuration(durationSeconds)}`);
        } else if (!checkedStaleRecoveryKeys.has(key)) {
          checkedStaleRecoveryKeys.add(key);
          // Close all lingering active notifications from before a server restart (checked once per key)
          const lingeringDocs = await Notification.find({
            deviceId: targetDeviceId,
            type: alertCheck.type,
            userEmail: { $in: [user.email, normalizedEmail] },
            isActive: true
          });
          for (const lingering of lingeringDocs) {
            const start = new Date(lingering.startTime || lingering.timestamp || eventTime);
            const durationSeconds = Math.max(0, Math.round((eventTime.getTime() - start.getTime()) / 1000));
            lingering.endTime = eventTime;
            lingering.durationSeconds = durationSeconds;
            lingering.isActive = false;
            await lingering.save();
          }
        }
      }
    }

    for (const alert of alerts) {
      // Prevent creating duplicate breach rows if a recent identical alert exists within 5 minutes
      const recentAlert = await Notification.findOne({
        deviceId: targetDeviceId,
        type: alert.type,
        userEmail: { $in: [user.email, normalizedEmail] },
        timestamp: { $gte: new Date(Date.now() - 5 * 60 * 1000) }
      });

      if (!recentAlert) {
        const savedNotif = await new Notification({
          deviceId: targetDeviceId,
          title: 'Limit Exceeded',
          message: alert.msg,
          type: alert.type,
          userEmail: normalizedEmail,
          timestamp: alert.startTime,
          startTime: alert.startTime,
          endTime: null,
          durationSeconds: null,
          isActive: true
        }).save();

        activeBreachSessions.set(alert.key, {
          notificationId: savedNotif._id,
          startTime: alert.startTime
        });

        // Send FCM push notifications to THIS user specifically
        try {
          const tokens = await DeviceToken.find({ userEmail: normalizedEmail });
          const registrationTokens = tokens.map(t => t.token);

          if (registrationTokens.length > 0) {
            const fcmMessage = {
              data: {
                title: `⚠️ Alert: ${displayLabel}`,
                body: `${alert.msg} (Started: ${formatISTDateTime(alert.startTime)})`,
                alertId: alert.type === 'PF' ? 'PF' : `ALERT_${Date.now()}`,
                deviceId: targetDeviceId,
              },
              tokens: registrationTokens,
              android: {
                priority: 'high',
              },
            };

            const response = await admin.messaging().sendEachForMulticast(fcmMessage);
            console.log(`📲 Successfully sent ${response.successCount} push notifications to ${user.email}`);

            if (response.failureCount > 0) {
              const failedTokens = [];
              response.responses.forEach((resp, idx) => {
                if (!resp.success) failedTokens.push(registrationTokens[idx]);
              });
              if (failedTokens.length > 0) {
                await DeviceToken.deleteMany({ token: { $in: failedTokens } });
              }
            }
          }
        } catch (fcmErr) {
          console.error(`❌ FCM Send Error for ${user.email}:`, fcmErr.message);
        }
      }
    }
  }
}

// Process incoming MQTT messages
mqttClient.on('message', async (topic, message) => {
  // console.log(`📩 Received message on [${topic}]:`, message.toString());
  
  let deviceId = null;
  let topicDeviceType = null;
  if (topic === 'EMS1/data') {
    deviceId = 'RICE_MILL_001';
  } else if (topic === 'APFC1/data') {
    deviceId = 'APFC_001';
    topicDeviceType = 'APFC';
  } else if (topic === 'APFCtst/data') {
    deviceId = 'APFC_v1';
    topicDeviceType = 'APFC';
  } else if (topic === 'MS1/data') {
    deviceId = 'MS_001';
    topicDeviceType = 'MS';
  } else if (topic.startsWith('EMS/') && topic.endsWith('/data')) {
    // Pattern: EMS/DEVICE_ID/data
    deviceId = topic.split('/')[1];
  } else if (topic.startsWith('APFC/') && topic.endsWith('/data')) {
    // Pattern: APFC/DEVICE_ID/data
    deviceId = topic.split('/')[1];
    topicDeviceType = 'APFC';
  } else if (topic.startsWith('MS/') && topic.endsWith('/data')) {
    // Pattern: MS/DEVICE_ID/data
    deviceId = topic.split('/')[1];
    topicDeviceType = 'MS';
  }

  if (deviceId) {
    try {
      const deviceDoc = await getDeviceMetaCached(deviceId);
      const isTopicOrConfiguredMs = topicDeviceType === 'MS' || (deviceDoc && deviceDoc.deviceType === 'MS');

      // Throttle high-frequency Monitoring System (MS) streams (~2 msg/s) down to 1 msg per 5s BEFORE JSON parsing
      const nowMs = Date.now();
      if (isTopicOrConfiguredMs) {
        const lastMsTime = msLastProcessedTimes.get(deviceId) || 0;
        if (nowMs - lastMsTime < MS_THROTTLE_MS) {
          return;
        }
        msLastProcessedTimes.set(deviceId, nowMs);
      }

      const rawStr = message.toString().trim();
      if (!rawStr) return;

      let payload;
      try {
        payload = JSON.parse(rawStr);
      } catch (parseErr) {
        if (rawStr.startsWith('{')) {
          // Recover truncated device JSON payloads (e.g., 512-byte MQTT firmware buffer cutoff)
          let candidate = rawStr;
          for (let attempt = 0; attempt < 4; attempt++) {
            const lastComma = candidate.lastIndexOf(',');
            if (lastComma <= 0) break;
            candidate = candidate.slice(0, lastComma).trimEnd();
            try {
              payload = JSON.parse(`${candidate}}`);
              break;
            } catch (_) {
              // Keep trimming back to the last complete key:value pair
            }
          }
          if (!payload) return;
        } else if (rawStr === '226' || /^error\s*[:=]?\s*226$/i.test(rawStr)) {
          payload = { status: 'error', error: 226 };
        } else {
          return; // Ignore empty or invalid non-JSON payloads
        }
      }

      if (typeof payload === 'number' && payload === 226) {
        payload = { status: 'error', error: 226 };
      }

      if (!payload || typeof payload !== 'object') return;
      if (payload.status === "no_data") return;

      // Detect Monitoring System (MS) payload shape even if deviceType wasn't pre-set in DB
      const hasMsPayloadFields = Boolean(
        payload.ExportWh !== undefined ||
        payload.ForwardedWh !== undefined ||
        payload.LagVArh !== undefined ||
        payload.NetWh !== undefined
      );
      const isMsDevice = isTopicOrConfiguredMs || hasMsPayloadFields;

      if (!isTopicOrConfiguredMs && hasMsPayloadFields) {
        const lastMsTime = msLastProcessedTimes.get(deviceId) || 0;
        if (nowMs - lastMsTime < MS_THROTTLE_MS) {
          return;
        }
        msLastProcessedTimes.set(deviceId, nowMs);
        // Auto-tag Device as 'MS' if not yet configured
        if (!deviceDoc || deviceDoc.deviceType !== 'MS') {
          await Device.findOneAndUpdate(
            { deviceId },
            { $set: { deviceType: 'MS' } },
            { upsert: true }
          );
          deviceMetaCache.delete(deviceId);
        }
      } else if (topicDeviceType === 'MS' && (!deviceDoc || deviceDoc.deviceType !== 'MS')) {
        await Device.findOneAndUpdate(
          { deviceId },
          { $set: { deviceType: 'MS' } },
          { upsert: true }
        );
        deviceMetaCache.delete(deviceId);
      }

      // Detect Error 226 (Power Off / MCCB Tripped)
      const isError226 = Boolean(
        payload.Code === 226 ||
        payload.Code === '226' ||
        payload.code === 226 ||
        payload.code === '226' ||
        payload.error === 226 ||
        payload.error === '226' ||
        payload.Error === 226 ||
        payload.Error === '226' ||
        payload.errorCode === 226 ||
        payload.errorCode === '226' ||
        payload.ErrorCode === 226 ||
        payload.ErrorCode === '226' ||
        payload.err === 226 ||
        payload.err === '226' ||
        payload.Err === 226 ||
        payload.Err === '226' ||
        payload.status === 226 ||
        payload.status === '226' ||
        (payload.status === 'error' && (payload.error == 226 || payload.err == 226 || payload.code == 226 || payload.Code == 226 || payload.errorCode == 226 || payload.ErrorCode == 226 || payload.message == '226' || payload.msg == '226'))
      );

      // Always use server reception time (represented in IST) rather than trusting device Timestamp
      const incomingTimestamp = new Date();
      const previousStatus = deviceStatuses.get(deviceId) || 'online';
      const currentStatus = (payload.status === 'error' || isError226) ? 'offline' : 'online';
      let statusChanged = false;

      if (currentStatus === 'online') {
        lastOnlineTimes.set(deviceId, incomingTimestamp);
        offlineSinceTimes.delete(deviceId);
        deviceStatuses.set(deviceId, 'online');
        deviceTrippedStates.set(deviceId, false);
      } else {
        if (!offlineSinceTimes.has(deviceId)) {
          const powerOffTime = lastOnlineTimes.get(deviceId) || incomingTimestamp;
          offlineSinceTimes.set(deviceId, powerOffTime);
          console.log(`⚡ [POWER OFF] Device ${deviceId} lost power at ${powerOffTime.toISOString()} (IST: ${formatISTDateTime(powerOffTime)})`);
        }
        deviceStatuses.set(deviceId, 'offline');
      }

      if (currentStatus !== previousStatus) {
        if (currentStatus === 'offline') {
          console.log(`📡 [STATUS] Device ${deviceId} went OFFLINE${isError226 ? ' (Error 226: APFC Panel Power off/MCCB Tripped)' : ''}`);
        } else {
          console.log(`📡 [STATUS] Device ${deviceId} came ONLINE`);
        }
        statusChanged = true;
      }

      // Detect Meter 2 fields in dual-meter payload (*1 suffix)
      const hasMeter2InPayload = (
        payload.TotalWatts1 !== undefined ||
        payload.TotalKW1 !== undefined ||
        payload.TotalVA1 !== undefined ||
        payload.TotalKVA1 !== undefined ||
        payload.TotalPF1 !== undefined ||
        payload.TotalWh1 !== undefined ||
        payload.TotalVAh1 !== undefined
      );
      if (hasMeter2InPayload) {
        knownMeter2Devices.add(deviceId);
      }
      const meter2DeviceId = getMeter2DeviceId(deviceId);
      const hasKnownMeter2 = hasMeter2InPayload || knownMeter2Devices.has(deviceId) || deviceStatuses.has(meter2DeviceId);

      // Map incoming fields to schema fields (New Format Support - Meter 1 & MS)
      if (payload.Timestamp !== undefined) {
        payload.DeviceTimestamp = String(payload.Timestamp);
      }
      if (payload.MeterID !== undefined) {
        payload.meterId = payload.MeterID;
      } else {
        payload.meterId = 1;
      }
      if (payload.Code !== undefined) {
        payload.errorCode = payload.Code;
      }
      if (payload.TotalKW !== undefined) {
        payload.KW = Number(payload.TotalKW) / 1000;
      }
      if (payload.TotalKVA !== undefined) {
        payload.KVA = Number(payload.TotalKVA) / 1000;
      }
      if (payload.TotalKVAR !== undefined) {
        payload.KVAR = Number(payload.TotalKVAR) / 1000;
      }
      if (payload.TotalPF !== undefined) {
        payload.PF = Number(payload.TotalPF);
      }
      if (isMsDevice) {
        if (payload.KW !== undefined) payload.KW = Math.abs(payload.KW);
        if (payload.KW_R !== undefined) payload.KW_R = Math.abs(Number(payload.KW_R) / 1000);
        if (payload.KW_Y !== undefined) payload.KW_Y = Math.abs(Number(payload.KW_Y) / 1000);
        if (payload.KW_B !== undefined) payload.KW_B = Math.abs(Number(payload.KW_B) / 1000);
        if (payload.KVA_R !== undefined) payload.KVA_R = Number(payload.KVA_R) / 1000;
        if (payload.KVA_Y !== undefined) payload.KVA_Y = Number(payload.KVA_Y) / 1000;
        if (payload.KVA_B !== undefined) payload.KVA_B = Number(payload.KVA_B) / 1000;
        if (payload.KVAR_R !== undefined) payload.KVAR_R = Number(payload.KVAR_R) / 1000;
        if (payload.KVAR_Y !== undefined) payload.KVAR_Y = Number(payload.KVAR_Y) / 1000;
        if (payload.KVAR_B !== undefined) payload.KVAR_B = Number(payload.KVAR_B) / 1000;

        // MS energy registers are already in kWh / kVAh / kVArh (no /1000 needed)
        if (payload.ImportWh !== undefined) payload.ImportWh = Number(payload.ImportWh);
        if (payload.ExportWh !== undefined) payload.ExportWh = Number(payload.ExportWh);
        if (payload.NetWh !== undefined) payload.NetWh = Number(payload.NetWh);
        if (payload.ImportVAh !== undefined) payload.ImportVAh = Number(payload.ImportVAh);
        if (payload.ExportVAh !== undefined) payload.ExportVAh = Number(payload.ExportVAh);
        if (payload.ImportVArh !== undefined) payload.ImportVArh = Number(payload.ImportVArh);
        if (payload.ExportVArh !== undefined) payload.ExportVArh = Number(payload.ExportVArh);
        if (payload.ForwardedWh !== undefined) payload.ForwardedWh = Number(payload.ForwardedWh);
        if (payload.ForwardedVAh !== undefined) payload.ForwardedVAh = Number(payload.ForwardedVAh);
        if (payload.LagVArh !== undefined) payload.LagVArh = Number(payload.LagVArh);

        // Use ExportWh / ExportVAh for MS consumed energy & power calculations
        payload.KWH = payload.ExportWh !== undefined
          ? Number(payload.ExportWh)
          : (payload.ForwardedWh !== undefined ? Number(payload.ForwardedWh) : Number(payload.ImportWh || 0));
        payload.KVAH = payload.ExportVAh !== undefined
          ? Number(payload.ExportVAh)
          : (payload.ForwardedVAh !== undefined ? Number(payload.ForwardedVAh) : Number(payload.ImportVAh || 0));
      } else {
        if (payload.ImportWh !== undefined) {
          payload.KWH = payload.ImportWh;
        }
        if (payload.ImportVAh !== undefined) {
          payload.KVAH = payload.ImportVAh;
        }
      }
      if (payload.IR !== undefined) payload.I1 = payload.IR;
      if (payload.IY !== undefined) payload.I2 = payload.IY;
      if (payload.IB !== undefined) payload.I3 = payload.IB;

      // Map incoming fields to schema fields (Old Format Support)
      if (!isMsDevice && payload.KW1 !== undefined) {
        payload.KW_R = payload.KW1;
        payload.KW_Y = payload.KW2;
        payload.KW_B = payload.KW3;
        payload.KW = (payload.KW1 || 0) + (payload.KW2 || 0) + (payload.KW3 || 0);
      }
      if (payload.KVA1 !== undefined) {
        payload.KVA_R = payload.KVA1;
        payload.KVA_Y = payload.KVA2;
        payload.KVA_B = payload.KVA3;
        payload.KVA = (payload.KVA1 || 0) + (payload.KVA2 || 0) + (payload.KVA3 || 0);
      }
      if (payload.PF1 !== undefined) {
        payload.PF_R = payload.PF1;
        payload.PF_Y = payload.PF2;
        payload.PF_B = payload.PF3;
        payload.PF = ((payload.PF1 || 0) + (payload.PF2 || 0) + (payload.PF3 || 0)) / 3;
      }
      if (payload.F !== undefined) {
        payload.Freq = payload.F;
      }

      // Process Capacitor Statuses (S1 through S12) for EMS/APFC; MS devices do not use capacitors
      const capacitorKeys = ['S1','S2','S3','S4','S5','S6','S7','S8','S9','S10','S11','S12'];
      const hasCapacitorsInPayload = !isMsDevice && capacitorKeys.some(k => payload[k] !== undefined);
      let currentCapacitorStatesMap = {};

      if (!isMsDevice) {
        const cachedCaps = await getCapacitorStatesCached(deviceId);
        if (hasCapacitorsInPayload) {
          for (const key of capacitorKeys) {
            if (payload[key] !== undefined) {
              const boolStatus = Boolean(payload[key]);
              const existingEntry = cachedCaps[key];

              if (!existingEntry || existingEntry.status !== boolStatus) {
                await CapacitorState.findOneAndUpdate(
                  { deviceId, capacitorKey: key },
                  {
                    $set: { status: boolStatus, lastChanged: incomingTimestamp },
                    $push: {
                      history: {
                        $each: [{ status: boolStatus, timestamp: incomingTimestamp }],
                        $slice: -200
                      }
                    }
                  },
                  { upsert: true }
                );
                cachedCaps[key] = { status: boolStatus, lastChanged: incomingTimestamp };
                if (existingEntry) {
                  console.log(`🔌 [Capacitor Changed] ${deviceId} ${key} -> ${boolStatus} at ${incomingTimestamp.toISOString()}`);
                }
              }

              currentCapacitorStatesMap[key] = cachedCaps[key];
            }
          }
        } else {
          currentCapacitorStatesMap = { ...cachedCaps };
        }
      }

      const freshDeviceDoc = await getDeviceMetaCached(deviceId);
      const capacitorCount = freshDeviceDoc ? (freshDeviceDoc.capacitorCount || 10) : 10;
      const deviceType = isMsDevice
        ? 'MS'
        : (freshDeviceDoc ? (freshDeviceDoc.deviceType || topicDeviceType || 'EMS') : (topicDeviceType || 'EMS'));

      payload.capacitors = currentCapacitorStatesMap;
      payload.capacitorCount = capacitorCount;
      payload.deviceType = deviceType;
      payload.deviceId = deviceId;
      payload.parentDeviceId = deviceId;
      payload.hasMeter2 = Boolean(hasKnownMeter2);
      payload.status = currentStatus;
      payload.timestamp = currentStatus === 'offline'
        ? (offlineSinceTimes.get(deviceId) || incomingTimestamp)
        : incomingTimestamp;
      if (isError226) {
        payload.errorCode = 226;
        payload.errorMessage = 'APFC Panel Power off/MCCB Tripped';
      }

      const now = Date.now();
      const lastSaveTime = lastSaveTimes.get(deviceId) || 0;

      if (statusChanged || (now - lastSaveTime >= SAVE_INTERVAL)) {
        const newData = new MeterData(payload);
        await newData.save();
        lastSaveTimes.set(deviceId, now);
      }

      // Emit data over WebSockets to specific device room (Meter 1)
      io.to(payload.deviceId).emit('meterData', payload);
      if (payload.deviceId === '864180055652585') {
        for (const aliasId of Object.keys(DEMO_DEVICE_ALIAS)) {
          io.to(aliasId).emit('meterData', { ...payload, deviceId: aliasId, parentDeviceId: aliasId });
        }
      }

      // Process & emit Meter 2 independent stream if dual-meter payload or existing Meter 2 went offline
      let meter2Payload = null;
      if (hasMeter2InPayload || (hasKnownMeter2 && currentStatus === 'offline')) {
        if (currentStatus === 'online') {
          lastOnlineTimes.set(meter2DeviceId, incomingTimestamp);
          offlineSinceTimes.delete(meter2DeviceId);
          deviceStatuses.set(meter2DeviceId, 'online');
          deviceTrippedStates.set(meter2DeviceId, false);
        } else {
          if (!offlineSinceTimes.has(meter2DeviceId)) {
            offlineSinceTimes.set(meter2DeviceId, lastOnlineTimes.get(meter2DeviceId) || payload.timestamp);
          }
          deviceStatuses.set(meter2DeviceId, 'offline');
        }

        // Meter 2 reports TotalKW1 / TotalKVA1 directly in kW / kVA,
        // while TotalWh1 / TotalVAh1 arrive in Wh / VAh (divide by 1000 for kWh / kVAh).
        const kw2 = (payload.TotalKW1 != null && (Number(payload.TotalKW1) !== 0 || payload.TotalWatts1 == null || Number(payload.TotalWatts1) === 0))
          ? Number(payload.TotalKW1)
          : (Number(payload.TotalWatts1 ?? 0) / 1000);
        const kva2 = (payload.TotalKVA1 != null && (Number(payload.TotalKVA1) !== 0 || payload.TotalVA1 == null || Number(payload.TotalVA1) === 0))
          ? Number(payload.TotalKVA1)
          : (Number(payload.TotalVA1 ?? 0) / 1000);
        const kwh2 = payload.TotalWh1 != null ? (Number(payload.TotalWh1) / 1000) : 0;
        const kvah2 = payload.TotalVAh1 != null ? (Number(payload.TotalVAh1) / 1000) : 0;

        meter2Payload = {
          deviceId: meter2DeviceId,
          parentDeviceId: deviceId,
          meterId: 2,
          hasMeter2: true,
          KW: kw2,
          KVA: kva2,
          PF: payload.TotalPF1 != null ? Number(payload.TotalPF1) : 0,
          KWH: kwh2,
          KVAH: kvah2,
          capacitors: currentCapacitorStatesMap,
          capacitorCount,
          deviceType,
          status: currentStatus,
          timestamp: currentStatus === 'offline'
            ? (offlineSinceTimes.get(meter2DeviceId) || payload.timestamp)
            : incomingTimestamp,
          LastFailure: payload.LastFailure,
          SignalQuality: payload.SignalQuality,
          ...(isError226 ? { errorCode: 226, errorMessage: 'APFC Panel Power off/MCCB Tripped' } : {}),
        };

        const lastSaveTime2 = lastSaveTimes.get(meter2DeviceId) || 0;
        if (statusChanged || (now - lastSaveTime2 >= SAVE_INTERVAL)) {
          const newData2 = new MeterData(meter2Payload);
          await newData2.save();
          lastSaveTimes.set(meter2DeviceId, now);
        }

        io.to(meter2DeviceId).emit('meterData', meter2Payload);
      }

      // Handle Error 226 (Power Off / MCCB Tripped Alert)
      // Trigger strictly ONCE per trip episode until power recovers
      if (isError226) {
        const isAlreadyTripped = deviceTrippedStates.get(deviceId);
        if (!isAlreadyTripped) {
          deviceTrippedStates.set(deviceId, true);
          console.log(`🚨 [Trip Alert] Power Off / MCCB Tripped detected for device ${payload.deviceId}. Triggering alert once for this trip episode.`);

          const User = require('./models/User');
          const usersWithAccess = await User.find({ assignedDevices: payload.deviceId });
          
          for (const user of usersWithAccess) {
            const normalizedEmail = user.email.toLowerCase();
            
            console.log(`🚨 [Trip Alert] Dispatching alert to ${user.email} (Device: ${payload.deviceId})`);
            
            await new Notification({ 
              deviceId: payload.deviceId,
              title: `Power Off / Trip Alert`, 
              message: `APFC Panel Power off/MCCB Tripped`, 
              type: 'POWER_OFF',
              userEmail: normalizedEmail 
            }).save();
            
            // Send FCM push notifications to THIS user specifically
            try {
              const tokens = await DeviceToken.find({ userEmail: normalizedEmail });
              const registrationTokens = tokens.map(t => t.token);

              if (registrationTokens.length > 0) {
                const fcmMessage = {
                  data: {
                    title: `⚠️ Alert: ${payload.deviceId}`,
                    body: `APFC Panel Power off/MCCB Tripped`,
                    alertId: `POWER_OFF_${Date.now()}`,
                    deviceId: payload.deviceId,
                    type: 'POWER_OFF',
                  },
                  tokens: registrationTokens,
                  android: {
                    priority: 'high',
                  },
                };

                const response = await admin.messaging().sendEachForMulticast(fcmMessage);
                console.log(`📲 Successfully sent ${response.successCount} trip push notifications to ${user.email}`);
                
                // Cleanup invalid tokens
                if (response.failureCount > 0) {
                  const failedTokens = [];
                  response.responses.forEach((resp, idx) => {
                    if (!resp.success) failedTokens.push(registrationTokens[idx]);
                  });
                  if (failedTokens.length > 0) {
                    await DeviceToken.deleteMany({ token: { $in: failedTokens } });
                  }
                }
              }
            } catch (fcmErr) {
              console.error(`❌ FCM Send Error for ${user.email}:`, fcmErr.message);
            }
          }
        }
      }

      if (currentStatus === 'online') {
        // Reset tripped state upon power recovery
        if (deviceTrippedStates.get(deviceId)) {
          console.log(`🔌 [POWER RECOVERY] Device ${deviceId} power recovered / back ONLINE. Trip alert re-armed.`);
          deviceTrippedStates.set(deviceId, false);
        }
        // Alert Check (Per User) - Meter 1 and independent Meter 2
        await evaluateAndSendLimitAlerts(payload.deviceId, deviceId, payload);
        if (meter2Payload) {
          await evaluateAndSendLimitAlerts(meter2Payload.deviceId, deviceId, meter2Payload);
        }
      } else {
        await closeActiveBreachesForDevice(payload.deviceId, payload.timestamp);
        if (meter2Payload) {
          await closeActiveBreachesForDevice(meter2Payload.deviceId, meter2Payload.timestamp);
        }
      }

    } catch (err) {
      console.error("❌ Error processing MQTT message:", err.message);
    }
  }
});

// Daily Cron Job (Midnight IST) to calculate total kWh consumed per device
cron.schedule('0 0 * * *', async () => {
  try {
    const now = new Date();
    const todayStart = getISTMidnight(now);
    const yesterday = getISTMidnight(new Date(now.getTime() - 24 * 60 * 60 * 1000));

    const deviceIds = await MeterData.distinct('deviceId');
    console.log(`⏰ Running midnight IST cron for ${deviceIds.length} devices (Date: ${formatISTDateTime(yesterday)})...`);

    for (const deviceId of deviceIds) {
      // 1. Consumption calculation
      const minRec = await MeterData.findOne({ 
        deviceId, 
        timestamp: { $gte: yesterday, $lt: todayStart }, 
        KWH: { $gt: 0 } 
      }).sort({ KWH: 1 });
      
      const maxRec = await MeterData.findOne({ 
        deviceId, 
        timestamp: { $gte: yesterday, $lt: todayStart } 
      }).sort({ KWH: -1 });

      const minKvaRec = await MeterData.findOne({ 
        deviceId, 
        timestamp: { $gte: yesterday, $lt: todayStart }, 
        KVAH: { $gt: 0 } 
      }).sort({ KVAH: 1 });
      
      const maxKvaRec = await MeterData.findOne({ 
        deviceId, 
        timestamp: { $gte: yesterday, $lt: todayStart } 
      }).sort({ KVAH: -1 });

      if ((minRec && maxRec) || (isMeter2Id(deviceId) && maxRec)) {
        let consumedKWh = (minRec && maxRec) ? (maxRec.KWH - minRec.KWH) : 0;
        if (consumedKWh < 0) consumedKWh = maxRec.KWH; // Handle reset

        let consumedKVAh = 0;
        if (minKvaRec && maxKvaRec) {
          consumedKVAh = maxKvaRec.KVAH - minKvaRec.KVAH;
          if (consumedKVAh < 0) consumedKVAh = maxKvaRec.KVAH; // Handle reset
        }

        // 2. Aggregate Max/Min/Avg
        const stats = await MeterData.aggregate([
          { $match: { deviceId, timestamp: { $gte: yesterday, $lt: todayStart } } },
          { $group: {
            _id: null,
            avgPF: { $avg: { $cond: [{ $gt: ["$PF", 0] }, "$PF", null] } }
          }}
        ]);

        const getDayExtreme = async (field, sortOrder, excludeZero = false) => {
          let query = { deviceId, timestamp: { $gte: yesterday, $lt: todayStart } };
          if (excludeZero) query[field] = { $gt: 0 };
          return await MeterData.findOne(query).sort({ [field]: sortOrder }).lean();
        };

        const maxKVA = await getDayExtreme('KVA', -1);
        const minKVA = await getDayExtreme('KVA', 1, true);
        const maxKW = await getDayExtreme('KW', -1);
        const minKW = await getDayExtreme('KW', 1, true);
        const hourlyBreakdown = await computeHourlyDeviceBreakdown(deviceId, yesterday);
        const halfHourSnapshots = await computeHalfHourSnapshots(deviceId, yesterday);
        const shiftData = await computeShiftsForDate(deviceId, yesterday, halfHourSnapshots);

        await DailyUsage.updateOne(
          { date: yesterday, deviceId },
          { 
            totalKWh: consumedKWh,
            totalKVAh: consumedKVAh,
            maxKVA: maxKVA ? maxKVA.KVA : 0,
            maxKVATime: maxKVA ? maxKVA.timestamp : null,
            minKVA: minKVA ? minKVA.KVA : 0,
            minKVATime: minKVA ? minKVA.timestamp : null,
            maxKW: maxKW ? maxKW.KW : 0,
            maxKWTime: maxKW ? maxKW.timestamp : null,
            minKW: minKW ? minKW.KW : 0,
            minKWTime: minKW ? minKW.timestamp : null,
            avgPF: (stats.length > 0) ? (stats[0].avgPF || 0) : 0,
            dayShift: shiftData.dayShift,
            nightShift: shiftData.nightShift,
            hourlyBreakdown,
            halfHourSnapshots
          },
          { upsert: true }
        );
        console.log(`✅ Daily summary [${deviceId}] for ${formatISTDateTime(yesterday)} saved.`);
      }
    }

    // 3. Automated Daily Email Export for connected users
    try {
      const emailSettings = await UserSettings.find({ isEmailReportEnabled: true });
      console.log(`✉️ Running daily email reports for ${emailSettings.length} users...`);
      for (const settings of emailSettings) {
        await processDailyEmailExport(settings.userEmail, yesterday);
      }
    } catch (emailErr) {
      console.error('❌ Error during daily email cron export:', emailErr.message);
    }

    // 4. Cleanup: Delete data older than 2 days
    const cleanupDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const resultMeter = await MeterData.deleteMany({ timestamp: { $lt: cleanupDate } });
    console.log(`🧹 Cleanup: Removed ${resultMeter.deletedCount} MeterData records.`);

  } catch (err) {
    console.error('Error in cron job:', err);
  }
}, { timezone: 'Asia/Kolkata' });

// Helper to calculate historical day stats on-the-fly (fallback for missing DailyUsage)
async function calculateHistoricalDayStats(deviceId, date) {
  const start = getISTMidnight(date);
  const end = getISTEndOfDay(date);

  // console.log(`🔍 Calculating on-the-fly stats for ${deviceId} on ${start.toDateString()}...`);

  // 1. Basic Aggregation (Avg PF, Max/Min Values)
  const stats = await MeterData.aggregate([
    { $match: { deviceId, timestamp: { $gte: start, $lte: end } } },
    { $group: {
      _id: null,
      avgPF: { $avg: { $cond: [{ $gt: ["$PF", 0] }, "$PF", null] } },
      maxKVA: { $max: "$KVA" },
      minKVA: { $min: { $cond: [{ $gt: ["$KVA", 0] }, "$KVA", 700000] } },
      maxKW: { $max: "$KW" },
      minKW: { $min: { $cond: [{ $gt: ["$KW", 0] }, "$KW", 700000] } },
    }}
  ]);

  if (stats.length === 0) {
    // console.log(`⚠️ No MeterData found for ${deviceId} on ${start.toDateString()}`);
    return null;
  }

  const s = stats[0];
  if (s.minKVA === 700000) s.minKVA = 0;
  if (s.minKW === 700000) s.minKW = 0;

  // 2. Exact Timestamps for Extremes
  const getExtreme = async (field, sortOrder) => {
    return await MeterData.findOne({ deviceId, timestamp: { $gte: start, $lte: end }, [field]: { $gt: 0 } })
      .sort({ [field]: sortOrder })
      .lean();
  };

  const maxKVARec = await getExtreme('KVA', -1);
  const minKVARec = await getExtreme('KVA', 1);
  const maxKWRec = await getExtreme('KW', -1);
  const minKWRec = await getExtreme('KW', 1);

  // 3. Consumption (KWH Delta & KVAH Delta)
  const minKwh = await MeterData.findOne({ deviceId, timestamp: { $gte: start, $lte: end }, KWH: { $gt: 0 } })
    .sort({ KWH: 1 })
    .lean();
  const maxKwh = await MeterData.findOne({ deviceId, timestamp: { $gte: start, $lte: end } })
    .sort({ KWH: -1 })
    .lean();
  
  let consumption = 0;
  if (minKwh && maxKwh) {
    consumption = maxKwh.KWH - minKwh.KWH;
    if (consumption < 0) consumption = maxKwh.KWH;
  }

  const minKvah = await MeterData.findOne({ deviceId, timestamp: { $gte: start, $lte: end }, KVAH: { $gt: 0 } })
    .sort({ KVAH: 1 })
    .lean();
  const maxKvah = await MeterData.findOne({ deviceId, timestamp: { $gte: start, $lte: end } })
    .sort({ KVAH: -1 })
    .lean();

  let consumptionKVAh = 0;
  if (minKvah && maxKvah) {
    consumptionKVAh = maxKvah.KVAH - minKvah.KVAH;
    if (consumptionKVAh < 0) consumptionKVAh = maxKvah.KVAH;
  }

  return {
    totalKWh: consumption,
    totalKVAh: consumptionKVAh,
    maxKVA: s.maxKVA || 0,
    maxKVATime: maxKVARec ? maxKVARec.timestamp : null,
    minKVA: s.minKVA || 0,
    minKVATime: minKVARec ? minKVARec.timestamp : null,
    maxKW: s.maxKW || 0,
    maxKWTime: maxKWRec ? maxKWRec.timestamp : null,
    minKW: s.minKW || 0,
    minKWTime: minKWRec ? minKWRec.timestamp : null,
    avgPF: s.avgPF || 0,
    date: start
  };
}


// Get latest meter status
app.get('/api/status', async (req, res) => {
  try {
    const { deviceId } = req.query;
    const sourceDeviceId = resolveSourceDeviceId(deviceId);
    const query = sourceDeviceId ? { deviceId: sourceDeviceId } : {};
    const latest = await MeterData.findOne(query).sort({ timestamp: -1 }).lean();
    if (!latest) return res.status(404).json({ error: 'No data found' });

    const devId = latest.deviceId || sourceDeviceId;
    if (devId) {
      const lastOnline = lastOnlineTimes.get(devId);
      const offlineSince = offlineSinceTimes.get(devId);
      const now = Date.now();
      const isSilentOffline = lastOnline && (now - new Date(lastOnline).getTime() > 45000);

      if (latest.status === 'offline' || latest.errorCode === 226 || isSilentOffline) {
        latest.status = 'offline';
        if (offlineSince) {
          latest.timestamp = offlineSince;
        } else if (lastOnline) {
          latest.timestamp = lastOnline;
        }
      }

      const displayId = deviceId || devId;
      const baseDevId = getBaseDeviceId(displayId);
      const deviceDoc = await getDeviceMetaCached(baseDevId);
      latest.deviceId = displayId;
      latest.capacitorCount = deviceDoc ? (deviceDoc.capacitorCount || 10) : 10;
      latest.deviceType = deviceDoc ? (deviceDoc.deviceType || latest.deviceType || 'EMS') : (latest.deviceType || 'EMS');
      latest.capacitors = latest.deviceType === 'MS'
        ? {}
        : { ...(await getCapacitorStatesCached(baseDevId)) };
      latest.parentDeviceId = baseDevId;
      latest.meterId = isMeter2Id(devId) ? 2 : (latest.meterId || 1);
      latest.hasMeter2 = isMeter2Id(devId)
        ? true
        : Boolean(latest.hasMeter2 || knownMeter2Devices.has(baseDevId) || deviceStatuses.has(getMeter2DeviceId(baseDevId)));
    }

    res.json(latest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= APIs =================

// History Data for Graph (Hour/Day breakdown)
app.get('/api/history', async (req, res) => {
  try {
    const { range, deviceId: rawDeviceId } = req.query; // 'hour' or 'day'
    const deviceId = resolveSourceDeviceId(rawDeviceId);
    const normalizedRange = range === 'hour' ? 'hour' : 'day';
    const cacheKey = `history:${deviceId || 'all'}:${normalizedRange}`;

    const chartData = await getCached(cacheKey, 25000, async () => {
      const now = new Date();
      const startDate = normalizedRange === 'hour'
        ? new Date(now.getTime() - 60 * 60 * 1000)
        : getISTMidnight(now);

      const query = { timestamp: { $gte: startDate, $lte: now } };
      if (deviceId) query.deviceId = deviceId;

      const data = await MeterData.find(query)
        .select('timestamp KWH KVA KW -_id')
        .sort({ timestamp: 1 })
        .lean();

      let result = data;
      if (normalizedRange !== 'hour' && data.length > 360) {
        const step = Math.floor(data.length / 360);
        result = data.filter((_, i) => i % step === 0 || i === data.length - 1);
      }
      return result;
    });

    res.json(chartData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get User Settings
app.get('/api/settings', verifyToken, async (req, res) => {
  try {
    const userEmail = req.user.email;
    let settings = await UserSettings.findOne({ userEmail });
    if (!settings) {
      settings = new UserSettings({ userEmail });
      await settings.save();
    }
    // console.log(`⚙️ Settings fetched for ${userEmail}`);
    res.json(settings);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

async function closeActiveBreachesOnLimitRelax(userEmail, targetDeviceId, relaxedTypes) {
  if (!relaxedTypes || relaxedTypes.length === 0) return;
  const normalizedEmail = userEmail.toLowerCase();
  const now = new Date();

  // Clear in-memory breach tracking for matching keys
  for (const type of relaxedTypes) {
    for (const key of Array.from(activeBreachSessions.keys())) {
      if (key.startsWith(`${normalizedEmail}_`) && key.endsWith(`_${type}`)) {
        if (!targetDeviceId || key === `${normalizedEmail}_${targetDeviceId}_${type}`) {
          activeBreachSessions.delete(key);
        }
      }
    }
    for (const key of Array.from(breachCandidateStartTimes.keys())) {
      if (key.startsWith(`${normalizedEmail}_`) && key.endsWith(`_${type}`)) {
        if (!targetDeviceId || key === `${normalizedEmail}_${targetDeviceId}_${type}`) {
          breachCandidateStartTimes.delete(key);
        }
      }
    }
    for (const key of Object.keys(consecutiveBreachCounts)) {
      if (key.startsWith(`${normalizedEmail}_`) && key.endsWith(`_${type}`)) {
        if (!targetDeviceId || key === `${normalizedEmail}_${targetDeviceId}_${type}`) {
          delete consecutiveBreachCounts[key];
        }
      }
    }
    for (const key of Array.from(checkedStaleRecoveryKeys)) {
      if (key.startsWith(`${normalizedEmail}_`) && key.endsWith(`_${type}`)) {
        if (!targetDeviceId || key === `${normalizedEmail}_${targetDeviceId}_${type}`) {
          checkedStaleRecoveryKeys.delete(key);
        }
      }
    }
  }

  const query = {
    userEmail: { $in: [userEmail, normalizedEmail] },
    type: { $in: relaxedTypes },
    isActive: true
  };
  if (targetDeviceId) {
    query.deviceId = targetDeviceId;
  }

  const activeDocs = await Notification.find(query);
  for (const doc of activeDocs) {
    const start = new Date(doc.startTime || doc.timestamp || now);
    doc.endTime = now;
    doc.durationSeconds = Math.max(0, Math.round((now.getTime() - start.getTime()) / 1000));
    doc.isActive = false;
    await doc.save();
  }
  if (activeDocs.length > 0) {
    console.log(`✅ [Limit Relaxed] Closed ${activeDocs.length} active breach(es) for ${normalizedEmail} (${relaxedTypes.join(',')})`);
  }
}

// Update User Settings (supports per-meter limits when deviceId is provided)
app.post('/api/settings', verifyToken, async (req, res) => {
  try {
    const userEmail = req.user.email;
    const { deviceId, cmdLimit, cmdMaxGauge, powerLimit, powerMaxGauge, pfLimit } = req.body;
    const targetDeviceId = (typeof deviceId === 'string' && deviceId.trim().length > 0)
      ? deviceId.trim()
      : null;

    const prevDoc = await UserSettings.findOne({ userEmail }).lean();
    const prevEffective = resolveMeterSettings(prevDoc, targetDeviceId);

    const prefix = targetDeviceId ? `meterLimits.${targetDeviceId}.` : '';
    const updates = {};
    if (cmdLimit !== undefined) updates[`${prefix}cmdLimit`] = cmdLimit;
    if (cmdMaxGauge !== undefined) updates[`${prefix}cmdMaxGauge`] = cmdMaxGauge;
    if (powerLimit !== undefined) updates[`${prefix}powerLimit`] = powerLimit;
    if (powerMaxGauge !== undefined) updates[`${prefix}powerMaxGauge`] = powerMaxGauge;
    if (pfLimit !== undefined) updates[`${prefix}pfLimit`] = pfLimit;

    const settings = await UserSettings.findOneAndUpdate(
      { userEmail },
      { $set: updates },
      { returnDocument: 'after', upsert: true }
    ).lean();
    userSettingsCache.set(userEmail.toLowerCase(), { settings, expiresAt: Date.now() + 60 * 1000 });

    const relaxedTypes = [];
    if (cmdLimit !== undefined && Number(cmdLimit) > prevEffective.cmdLimit) relaxedTypes.push('CMD');
    if (powerLimit !== undefined && Number(powerLimit) > prevEffective.powerLimit) relaxedTypes.push('POWER');
    if (pfLimit !== undefined && Number(pfLimit) < prevEffective.pfLimit) relaxedTypes.push('PF');
    if (relaxedTypes.length > 0) {
      await closeActiveBreachesOnLimitRelax(userEmail, targetDeviceId, relaxedTypes);
    }

    res.json(settings);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Get Notification History
app.get('/api/notifications', verifyToken, async (req, res) => {
  try {
    const userEmail = req.user.email.toLowerCase();
    const latest = await Notification.find({ userEmail }).sort({ timestamp: -1 }).limit(70).lean();
    res.json(latest);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Clear Notifications
app.delete('/api/notifications', verifyToken, async (req, res) => {
  try {
    const userEmail = req.user.email;
    await Notification.deleteMany({ userEmail });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Delete Single Notification
app.delete('/api/notifications/:id', verifyToken, async (req, res) => {
  try {
    const userEmail = req.user.email;
    await Notification.findOneAndDelete({ _id: req.params.id, userEmail });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Register FCM Token
app.post('/api/fcm-token', verifyToken, async (req, res) => {
  try {
    const { token } = req.body;
    const userEmail = req.user.email.toLowerCase();
    if (!token) return res.status(400).json({ error: 'Token is required' });

    await DeviceToken.findOneAndUpdate(
      { token },
      { userEmail, lastUpdated: Date.now() },
      { upsert: true }
    );
    // console.log(`✅ FCM Token registered/updated for ${userEmail}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stop Alert API
app.post('/api/stop-alert', async (req, res) => {
  try {
    const { alertId } = req.body;
    // console.log(`🔕 Alert stopped by user: ${alertId}`);

    // Here you could also:
    // 1. Update alert status in DB
    // 2. Stop a physical siren via MQTT
    // 3. Emit a socket event to other users

    res.json({ success: true, message: 'Alert stopped signal received' });
  } catch (err) {
    console.error('❌ Stop alert error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Test Notification Route (Supports token or email)
app.post(['/api/test-notification', '/api/test-notification-by-email'], async (req, res) => {
  try {
    const { token, email, userEmail, title, message, deviceId } = req.body;
    const targetEmail = (email || userEmail || '').trim().toLowerCase();

    const notifTitle = title || 'Test Notification';
    const notifBody = message || 'This is a test notification from the server';
    const alertId = `TEST_${Date.now()}`;

    // Collect target FCM tokens
    let tokens = [];

    if (token) {
      tokens.push(token);
    }

    if (targetEmail) {
      const deviceTokens = await DeviceToken.find({ userEmail: targetEmail });
      deviceTokens.forEach(t => {
        if (t.token && !tokens.includes(t.token)) {
          tokens.push(t.token);
        }
      });

      // Fallback to User.fcmToken if no tokens found in DeviceToken collection
      if (tokens.length === 0) {
        const userDoc = await User.findOne({ email: targetEmail });
        if (userDoc && userDoc.fcmToken && !tokens.includes(userDoc.fcmToken)) {
          tokens.push(userDoc.fcmToken);
        }
      }

      // Save notification to DB history if email is provided
      await new Notification({
        deviceId: deviceId || 'TEST_DEVICE',
        title: notifTitle,
        message: notifBody,
        type: 'TEST',
        userEmail: targetEmail
      }).save();
    }

    if (!token && !targetEmail) {
      return res.status(400).json({ error: 'Either "email" or "token" is required in request body.' });
    }

    if (tokens.length === 0) {
      return res.status(404).json({ error: `No registered device FCM token found for email: ${targetEmail}` });
    }

    // Send push notification(s)
    let sendResult;
    if (tokens.length === 1) {
      const payload = {
        data: {
          title: notifTitle,
          body: notifBody,
          alertId: alertId,
        },
        token: tokens[0],
        android: { priority: 'high' },
      };
      sendResult = await admin.messaging().send(payload);
    } else {
      const payload = {
        data: {
          title: notifTitle,
          body: notifBody,
          alertId: alertId,
        },
        tokens: tokens,
        android: { priority: 'high' },
      };
      sendResult = await admin.messaging().sendEachForMulticast(payload);
      
      // Cleanup invalid / unregistered tokens from DB
      if (sendResult.failureCount > 0) {
        const failedTokens = [];
        sendResult.responses.forEach((resp, idx) => {
          if (!resp.success) {
            console.error(`⚠️ FCM failure for token [${tokens[idx].substring(0, 12)}...]:`, resp.error?.code || resp.error?.message);
            failedTokens.push(tokens[idx]);
          }
        });
        if (failedTokens.length > 0) {
          await DeviceToken.deleteMany({ token: { $in: failedTokens } });
          console.log(`🧹 Pruned ${failedTokens.length} expired FCM token(s) from database for ${targetEmail}`);
        }
      }
    }

    console.log(`📲 Test notification sent to ${targetEmail || token}: ${sendResult?.successCount ?? 1} success, ${sendResult?.failureCount ?? 0} failure`);
    res.json({
      success: (sendResult?.successCount ?? 1) > 0,
      recipient: targetEmail || token,
      tokensCount: tokens.length,
      result: sendResult
    });
  } catch (err) {
    console.error('❌ Test notification error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get Daily Usage for total calculation (multi-device support)
app.get('/api/daily-usage', async (req, res) => {
  try {
    const { fromDate, deviceId: rawDeviceId } = req.query; 
    if (!fromDate || !rawDeviceId) return res.status(400).json({ error: 'fromDate and deviceId are required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const start = getISTMidnight(fromDate);
    
    // 1. Get archived totals from start date (excluding today)
    const usages = await DailyUsage.find({ 
      deviceId, 
      date: { $gte: start } 
    }).lean();
    
    const archivedTotal = usages.reduce((sum, u) => sum + (u.totalKWh || 0), 0);
    const archivedKVaTotal = usages.reduce((sum, u) => sum + (u.totalKVAh || 0), 0);

    // 2. Get live total for today
    const liveToday = await calculateTodayConsumption(deviceId);
    const liveKvaToday = await calculateTodayKvaConsumption(deviceId);

    res.json({ 
      totalKWhConsumed: archivedTotal + liveToday,
      totalKVaConsumed: archivedKVaTotal + liveKvaToday
    });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Helper to calculate live today usage in IST
async function calculateTodayConsumption(deviceId) {
  const now = new Date();
  const todayStart = getISTMidnight(now);

  // 1. Get the current latest valid reading (never pick future-dated corrupted records)
  const currentNow = await MeterData.findOne({ deviceId, timestamp: { $lte: now }, KWH: { $gt: 0 } })
    .sort({ timestamp: -1 })
    .lean();
  if (!currentNow || !currentNow.KWH) {
    return 0;
  }

  // 2. Get the baseline (last reading BEFORE today in IST with a valid KWH > 0)
  let baseline = await MeterData.findOne({
    deviceId,
    timestamp: { $lt: todayStart },
    KWH: { $gt: 0 }
  }).sort({ timestamp: -1 }).lean();

  // 3. Fallback: Earliest record from today (IST) with a valid KWH > 0
  if (!baseline) {
    baseline = await MeterData.findOne({
      deviceId,
      timestamp: { $gte: todayStart, $lte: now },
      KWH: { $gt: 0 }
    }).sort({ timestamp: 1 }).lean();
  }

  let todayConsumption = 0;
  if (baseline && baseline.KWH && currentNow && currentNow.KWH) {
    if (currentNow.KWH >= baseline.KWH) {
      todayConsumption = currentNow.KWH - baseline.KWH;
    } else if (currentNow.KWH < baseline.KWH * 0.5) {
      // Genuine meter reset / rollover near 0
      todayConsumption = currentNow.KWH;
    } else {
      // Slight out-of-order / jitter between readings: use max today reading minus baseline
      const maxToday = await MeterData.findOne({
        deviceId,
        timestamp: { $gte: todayStart, $lte: now },
        KWH: { $gt: 0 }
      }).sort({ KWH: -1 }).lean();
      todayConsumption = (maxToday && maxToday.KWH > baseline.KWH)
        ? (maxToday.KWH - baseline.KWH)
        : 0;
    }
  }

  return todayConsumption;
}

// Helper to calculate live today KVA consumption in IST
async function calculateTodayKvaConsumption(deviceId) {
  const now = new Date();
  const todayStart = getISTMidnight(now);

  const currentNow = await MeterData.findOne({ deviceId, timestamp: { $lte: now }, KVAH: { $gt: 0 } })
    .sort({ timestamp: -1 })
    .lean();
  if (!currentNow || !currentNow.KVAH) {
    return 0;
  }

  let baseline = await MeterData.findOne({
    deviceId,
    timestamp: { $lt: todayStart },
    KVAH: { $gt: 0 }
  }).sort({ timestamp: -1 }).lean();

  if (!baseline) {
    baseline = await MeterData.findOne({
      deviceId,
      timestamp: { $gte: todayStart, $lte: now },
      KVAH: { $gt: 0 }
    }).sort({ timestamp: 1 }).lean();
  }

  let todayConsumption = 0;
  if (baseline && baseline.KVAH && currentNow && currentNow.KVAH) {
    if (currentNow.KVAH >= baseline.KVAH) {
      todayConsumption = currentNow.KVAH - baseline.KVAH;
    } else if (currentNow.KVAH < baseline.KVAH * 0.5) {
      // Genuine meter reset / rollover near 0
      todayConsumption = currentNow.KVAH;
    } else {
      const maxToday = await MeterData.findOne({
        deviceId,
        timestamp: { $gte: todayStart, $lte: now },
        KVAH: { $gt: 0 }
      }).sort({ KVAH: -1 }).lean();
      todayConsumption = (maxToday && maxToday.KVAH > baseline.KVAH)
        ? (maxToday.KVAH - baseline.KVAH)
        : 0;
    }
  }

  return todayConsumption;
}

// Get Today's Consumption (Midnight to Now)
app.get('/api/today-usage', async (req, res) => {
  try {
    const rawDeviceId = req.query.deviceId;
    if (!rawDeviceId) return res.status(400).json({ error: 'deviceId is required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const payload = await getCached(`today:${deviceId}`, 25000, async () => {
      const [todayConsumption, todayKvaConsumption] = await Promise.all([
        calculateTodayConsumption(deviceId),
        calculateTodayKvaConsumption(deviceId)
      ]);
      return { todayKWh: todayConsumption, todayKVAh: todayKvaConsumption };
    });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= Analysis APIs =================

// 1. Get Historical KWH Usage (up to 50 days)
app.get('/api/analysis/historical-usage', async (req, res) => {
  try {
    const { deviceId: rawDeviceId, days: daysCount = 7 } = req.query;
    if (!rawDeviceId) return res.status(400).json({ error: 'deviceId is required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const limit = Math.min(parseInt(daysCount, 10) || 7, 60); // Cap at 60 days
    const results = await getCached(`hist:${deviceId}:${limit}`, 60000, async () => {
      const rows = [];
      const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      
      for (let i = limit - 1; i >= 0; i--) {
        const targetDate = getISTMidnight(new Date(Date.now() - i * 24 * 60 * 60 * 1000));
        const dateKey = new Date(targetDate).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
        if (dateKey === '2026-12-27') continue;

        const istDayName = new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Kolkata',
          weekday: 'short'
        }).format(targetDate);

        let kwh = 0;
        let kvah = 0;
        if (i === 0) {
          kwh = await calculateTodayConsumption(deviceId);
          kvah = await calculateTodayKvaConsumption(deviceId);
        } else {
          const record = await DailyUsage.findOne({ deviceId, date: targetDate }).lean();
          if (record) {
            kwh = record.totalKWh || 0;
            kvah = record.totalKVAh || 0;
            if (!kvah) {
              const fallback = await calculateHistoricalDayStats(deviceId, targetDate);
              if (fallback && fallback.totalKVAh > 0) {
                kvah = fallback.totalKVAh;
                await DailyUsage.updateOne({ _id: record._id }, { $set: { totalKVAh: kvah } });
              }
            }
          } else {
            const fallback = await calculateHistoricalDayStats(deviceId, targetDate);
            kwh = fallback ? (fallback.totalKWh || 0) : 0;
            kvah = fallback ? (fallback.totalKVAh || 0) : 0;
          }
        }

        if (kvah > 0 || i === 0) {
          rows.push({
            label: istDayName || dayNames[targetDate.getDay()],
            fullDate: targetDate,
            kwh: kwh,
            kvah: kvah
          });
        }
      }
      return rows;
    });

    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 1.5 Get Hourly Consumed kWh & kVAh Breakdown for a specific day (IST)
app.get('/api/analysis/hourly-usage', async (req, res) => {
  try {
    const { deviceId: rawDeviceId, date } = req.query;
    if (!rawDeviceId) return res.status(400).json({ error: 'deviceId is required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const targetDate = date ? getISTMidnight(date) : getISTMidnight(new Date());
    const todayStart = getISTMidnight(new Date());
    const dateKey = new Date(targetDate).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const hourly = await getCached(`hourly:${deviceId}:${dateKey}`, 30000, async () => {
      // Past days: serve permanently stored hourlyBreakdown from DailyUsage when available
      if (targetDate < todayStart) {
        const saved = await DailyUsage.findOne({ deviceId, date: targetDate })
          .select('hourlyBreakdown')
          .lean();
        if (saved && Array.isArray(saved.hourlyBreakdown) && saved.hourlyBreakdown.length > 0) {
          return saved.hourlyBreakdown;
        }
        // Fallback: compute from raw MeterData if still within 48h retention and archive permanently
        const computed = await computeHourlyDeviceBreakdown(deviceId, targetDate);
        const hasData = computed.some((r) => (r.sampleCount || 0) > 0 || (r.kwh || 0) > 0 || (r.kvah || 0) > 0);
        if (hasData) {
          await DailyUsage.updateOne(
            { deviceId, date: targetDate },
            { $set: { hourlyBreakdown: computed } },
            { upsert: true }
          );
        }
        return computed;
      }

      // Today: compute live from MeterData
      return await computeHourlyDeviceBreakdown(deviceId, targetDate);
    });

    res.json(hourly);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 1.6 Get Consumed kVAh & kWh between two IST timings on a single day
// Today: exact minute-level calculation from MeterData
// Previous dates: 30-min interval calculation from permanently stored halfHourSnapshots
app.get('/api/analysis/time-range-usage', async (req, res) => {
  try {
    const { deviceId: rawDeviceId, date, startTime, endTime } = req.query;
    if (!rawDeviceId || !startTime || !endTime) {
      return res.status(400).json({ error: 'deviceId, startTime, and endTime are required' });
    }
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const parseTimeMins = (str) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(str).trim());
      if (!m) return null;
      const hh = Number(m[1]);
      const mm = Number(m[2]);
      if (hh === 24 && mm === 0) return 1440;
      if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
      return hh * 60 + mm;
    };

    const startMins = parseTimeMins(startTime);
    const endMins = parseTimeMins(endTime);
    if (startMins === null || endMins === null || endMins <= startMins) {
      return res.status(400).json({ error: 'Invalid time range: endTime must be after startTime' });
    }

    const targetDate = date ? getISTMidnight(date) : getISTMidnight(new Date());
    const todayStart = getISTMidnight(new Date());
    const isToday = targetDate.getTime() >= todayStart.getTime();

    const computeDeltaFromSeries = (points) => {
      let prevKwh = null;
      let prevKvah = null;
      let consumedKwh = 0;
      let consumedKvah = 0;
      let actualStart = null;
      let actualEnd = null;

      for (const pt of points) {
        if (!pt) continue;
        if (!actualStart && pt.timestamp) actualStart = pt.timestamp;
        if (pt.timestamp) actualEnd = pt.timestamp;

        const curKwh = Number(pt.KWH ?? pt.kwh ?? 0);
        if (curKwh > 0) {
          if (prevKwh === null) {
            prevKwh = curKwh;
          } else if (curKwh >= prevKwh) {
            consumedKwh += (curKwh - prevKwh);
            prevKwh = curKwh;
          } else if (curKwh < prevKwh * 0.5) {
            consumedKwh += curKwh;
            prevKwh = curKwh;
          }
        }

        const curKvah = Number(pt.KVAH ?? pt.kvah ?? 0);
        if (curKvah > 0) {
          if (prevKvah === null) {
            prevKvah = curKvah;
          } else if (curKvah >= prevKvah) {
            consumedKvah += (curKvah - prevKvah);
            prevKvah = curKvah;
          } else if (curKvah < prevKvah * 0.5) {
            consumedKvah += curKvah;
            prevKvah = curKvah;
          }
        }
      }

      return {
        consumedKVAh: parseFloat(consumedKvah.toFixed(2)),
        consumedKWh: parseFloat(consumedKwh.toFixed(2)),
        actualStart,
        actualEnd,
        sampleCount: points.length
      };
    };

    if (isToday) {
      const startTs = new Date(targetDate.getTime() + startMins * 60 * 1000);
      const endTs = new Date(targetDate.getTime() + endMins * 60 * 1000);
      const points = await MeterData.find({
        deviceId,
        timestamp: { $gte: startTs, $lte: endTs }
      })
        .select('timestamp KWH KVAH -_id')
        .sort({ timestamp: 1 })
        .lean();

      const stats = computeDeltaFromSeries(points);
      return res.json({ ...stats, startTime, endTime, source: 'live' });
    }

    // Previous date: enforce 30-min intervals and read from permanent halfHourSnapshots
    if (startMins % 30 !== 0 || endMins % 30 !== 0) {
      return res.status(400).json({ error: 'Previous dates support 30-minute intervals only (e.g. 07:30 to 18:30)' });
    }

    const startSlot = startMins / 30;
    const endSlot = endMins / 30;

    let saved = await DailyUsage.findOne({ deviceId, date: targetDate })
      .select('halfHourSnapshots')
      .lean();
    let snapshots = saved && Array.isArray(saved.halfHourSnapshots) ? saved.halfHourSnapshots : [];

    if (snapshots.length === 0) {
      snapshots = await computeHalfHourSnapshots(deviceId, targetDate);
      if (snapshots.length > 0) {
        await DailyUsage.updateOne(
          { deviceId, date: targetDate },
          { $set: { halfHourSnapshots: snapshots } },
          { upsert: true }
        );
      }
    }

    const rangeSnaps = snapshots.filter(
      (s) => s.slot >= startSlot && s.slot <= endSlot && s.timestamp != null && (s.kvah > 0 || s.kwh > 0)
    );
    const stats = computeDeltaFromSeries(rangeSnaps);
    return res.json({ ...stats, startTime, endTime, source: 'archived' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function computeShiftsForDate(deviceId, targetDateInput, precomputedSnaps = null) {
  const now = new Date();
  const todayStart = getISTMidnight(now);
  const targetDate = getISTMidnight(targetDateInput || now);
  const prevDate = getISTMidnight(new Date(targetDate.getTime() - 24 * 60 * 60 * 1000));
  const isToday = targetDate.getTime() >= todayStart.getTime();

  const calcDeltaFromPoints = (points) => {
    let prevKwh = null;
    let prevKvah = null;
    let consumedKwh = 0;
    let consumedKvah = 0;

    for (const pt of points) {
      if (!pt) continue;
      const curKwh = Number(pt.KWH ?? pt.kwh ?? 0);
      if (curKwh > 0) {
        if (prevKwh === null) {
          prevKwh = curKwh;
        } else if (curKwh >= prevKwh) {
          consumedKwh += (curKwh - prevKwh);
          prevKwh = curKwh;
        } else if (curKwh < prevKwh * 0.5) {
          consumedKwh += curKwh;
          prevKwh = curKwh;
        }
      }

      const curKvah = Number(pt.KVAH ?? pt.kvah ?? 0);
      if (curKvah > 0) {
        if (prevKvah === null) {
          prevKvah = curKvah;
        } else if (curKvah >= prevKvah) {
          consumedKvah += (curKvah - prevKvah);
          prevKvah = curKvah;
        } else if (curKvah < prevKvah * 0.5) {
          consumedKvah += curKvah;
          prevKvah = curKvah;
        }
      }
    }

    return {
      kvah: parseFloat(consumedKvah.toFixed(2)),
      kwh: parseFloat(consumedKwh.toFixed(2))
    };
  };

  const calcWindowFromRaw = async (startTs, endTs) => {
    if (now <= startTs) return { kvah: 0, kwh: 0 };
    const effectiveEnd = now < endTs ? now : endTs;
    const points = await MeterData.find({
      deviceId,
      timestamp: { $gte: startTs, $lte: effectiveEnd }
    })
      .select('KWH KVAH -_id')
      .sort({ timestamp: 1 })
      .lean();
    return calcDeltaFromPoints(points);
  };

  const eightAmTarget = new Date(targetDate.getTime() + 8 * 60 * 60 * 1000);
  const eightPmTarget = new Date(targetDate.getTime() + 20 * 60 * 60 * 1000);
  const eightPmPrev = new Date(prevDate.getTime() + 20 * 60 * 60 * 1000);

  if (isToday) {
    const [dayShift, nightShift, todayKwh, todayKvah] = await Promise.all([
      calcWindowFromRaw(eightAmTarget, eightPmTarget),
      calcWindowFromRaw(eightPmPrev, eightAmTarget),
      calculateTodayConsumption(deviceId),
      calculateTodayKvaConsumption(deviceId)
    ]);
    return {
      dayShift,
      nightShift,
      today: {
        kvah: parseFloat(Number(todayKvah || 0).toFixed(2)),
        kwh: parseFloat(Number(todayKwh || 0).toFixed(2))
      }
    };
  }

  // Past date: check saved DailyUsage first
  const [savedTarget, savedPrev] = await Promise.all([
    DailyUsage.findOne({ deviceId, date: targetDate })
      .select('dayShift nightShift halfHourSnapshots totalKWh totalKVAh')
      .lean(),
    DailyUsage.findOne({ deviceId, date: prevDate })
      .select('halfHourSnapshots')
      .lean()
  ]);

  const hasSavedShifts = savedTarget && savedTarget.dayShift && savedTarget.nightShift &&
    ((savedTarget.dayShift.kvah || 0) > 0 || (savedTarget.nightShift.kvah || 0) > 0);
  if (hasSavedShifts) {
    return {
      dayShift: savedTarget.dayShift,
      nightShift: savedTarget.nightShift,
      today: {
        kvah: parseFloat(Number(savedTarget.totalKVAh || 0).toFixed(2)),
        kwh: parseFloat(Number(savedTarget.totalKWh || 0).toFixed(2))
      }
    };
  }

  // Compute from raw MeterData if still within 48h TTL, else from halfHourSnapshots
  let dayShift = await calcWindowFromRaw(eightAmTarget, eightPmTarget);
  let nightShift = await calcWindowFromRaw(eightPmPrev, eightAmTarget);

  const targetSnaps = precomputedSnaps ||
    (savedTarget && Array.isArray(savedTarget.halfHourSnapshots) ? savedTarget.halfHourSnapshots : []);
  const prevSnaps = savedPrev && Array.isArray(savedPrev.halfHourSnapshots) ? savedPrev.halfHourSnapshots : [];

  if (dayShift.kvah === 0 && targetSnaps.length > 0) {
    const daySnaps = targetSnaps.filter((s) => s.slot >= 16 && s.slot <= 40 && s.timestamp != null && (s.kvah > 0 || s.kwh > 0));
    dayShift = calcDeltaFromPoints(daySnaps);
  }
  if (nightShift.kvah === 0 && (prevSnaps.length > 0 || targetSnaps.length > 0)) {
    const prevPart = prevSnaps.filter((s) => s.slot >= 40 && s.slot <= 48 && s.timestamp != null && (s.kvah > 0 || s.kwh > 0));
    const curPart = targetSnaps.filter((s) => s.slot >= 0 && s.slot <= 16 && s.timestamp != null && (s.kvah > 0 || s.kwh > 0));
    nightShift = calcDeltaFromPoints([...prevPart, ...curPart]);
  }

  if (dayShift.kvah > 0 || nightShift.kvah > 0) {
    await DailyUsage.updateOne(
      { deviceId, date: targetDate },
      { $set: { dayShift, nightShift } },
      { upsert: true }
    );
  }

  return {
    dayShift,
    nightShift,
    today: {
      kvah: parseFloat(Number(savedTarget?.totalKVAh || 0).toFixed(2)),
      kwh: parseFloat(Number(savedTarget?.totalKWh || 0).toFixed(2))
    }
  };
}

// 1.7 Get MS Shift & Today Consumption Summary (8 AM-8 PM, 8 PM-8 AM, 00:00-Now IST)
app.get('/api/analysis/ms-shift-summary', async (req, res) => {
  try {
    const { deviceId: rawDeviceId, date } = req.query;
    if (!rawDeviceId) return res.status(400).json({ error: 'deviceId is required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const targetDate = date ? getISTMidnight(date) : getISTMidnight(new Date());
    const dateKey = new Date(targetDate).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    const payload = await getCached(`ms-shifts:${deviceId}:${dateKey}`, 30000, async () => {
      return await computeShiftsForDate(deviceId, targetDate);
    });

    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get Period Max/Min Stats (KVA, KW, PF)
app.get('/api/analysis/period-stats', async (req, res) => {
  try {
    const { deviceId: rawDeviceId, fromDate, toDate } = req.query;
    if (!rawDeviceId) return res.status(400).json({ error: 'deviceId is required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);
    
    const start = fromDate ? new Date(fromDate) : getISTMidnight(new Date());
    const end = toDate ? new Date(toDate) : getISTEndOfDay(new Date());
    const cacheKey = `pstats:${deviceId}:${start.toISOString().slice(0, 13)}:${end.toISOString().slice(0, 13)}`;
    const payload = await getCached(cacheKey, 30000, async () => {
    const todayStart = getISTMidnight(new Date());

    // 1. Get History from DailyUsage (up to yesterday)
    let historicalUsages = await DailyUsage.find({
      deviceId,
      date: { $gte: start, $lt: todayStart }
    }).lean();

    // 1.1 Fallback logic: If we are looking for a specific day (like yesterday) 
    // and it's missing from DailyUsage, calculate it from raw data.
    if (historicalUsages.length === 0 && start < todayStart) {
      // Calculate how many days we are looking for
      const dayDiff = Math.ceil((todayStart - start) / (700 * 60 * 60 * 24));
      
      // If it's a small range (last 2 days), we can afford to calculate it live
      if (dayDiff <= 2) {
        const fallbackData = [];
        for (let i = 0; i < dayDiff; i++) {
          const d = new Date(start);
          d.setDate(d.getDate() + i);
          const stats = await calculateHistoricalDayStats(deviceId, d);
          if (stats) fallbackData.push(stats);
        }
        historicalUsages = fallbackData;
      }
    }

    // 2. Get Live Today from MeterData
    let todayStats = null;
    if (end >= todayStart) {
      const stats = await MeterData.aggregate([
        { $match: { deviceId, timestamp: { $gte: todayStart, $lte: end } } },
        { $group: {
          _id: null,
          avgPF: { $avg: { $cond: [{ $gt: ["$PF", 0] }, "$PF", null] } },
          maxKVA: { $max: "$KVA" },
          minKVA: { $min: { $cond: [{ $gt: ["$KVA", 0] }, "$KVA", 700000] } }, // Use large fallback for min
          maxKW: { $max: "$KW" },
          minKW: { $min: { $cond: [{ $gt: ["$KW", 0] }, "$KW", 700000] } },
        }}
      ]);
      if (stats.length > 0) {
        todayStats = stats[0];
        // Correct min values if no data > 0 was found
        if (todayStats.minKVA === 700000) todayStats.minKVA = 0;
        if (todayStats.minKW === 700000) todayStats.minKW = 0;
        
        // For today's extreme times, we need a separate query since aggregate doesn't return which record had the max
        const getLiveExtreme = async (field, sortOrder) => {
          return await MeterData.findOne({ deviceId, timestamp: { $gte: todayStart, $lte: end }, [field]: { $gt: 0 } }).sort({ [field]: sortOrder }).lean();
        };
        todayStats.maxKVARec = await getLiveExtreme('KVA', -1);
        todayStats.minKVARec = await getLiveExtreme('KVA', 1);
        todayStats.maxKWRec = await getLiveExtreme('KW', -1);
        todayStats.minKWRec = await getLiveExtreme('KW', 1);
      }
    }

    // Combine Historical and Today
    const findGlobalMax = (hField, hTimeField, tVal, tTime) => {
      let maxVal = tVal || 0;
      let maxTime = tTime || null;
      for (const u of historicalUsages) {
        if ((u[hField] || 0) >= maxVal) {
          maxVal = u[hField];
          maxTime = u[hTimeField];
        }
      }
      return { val: maxVal, time: maxTime };
    };

    const findGlobalMin = (hField, hTimeField, tVal, tTime) => {
      let minVal = (tVal && tVal > 0) ? tVal : null;
      let minTime = tTime || null;
      for (const u of historicalUsages) {
        if (u[hField] > 0 && (minVal === null || u[hField] <= minVal)) {
          minVal = u[hField];
          minTime = u[hTimeField];
        }
      }
      return { val: minVal || 0, time: minTime };
    };

    const kvaMax = findGlobalMax('maxKVA', 'maxKVATime', todayStats?.maxKVA, todayStats?.maxKVARec?.timestamp);
    const kvaMin = findGlobalMin('minKVA', 'minKVATime', todayStats?.minKVA, todayStats?.minKVARec?.timestamp);
    const kwMax = findGlobalMax('maxKW', 'maxKWTime', todayStats?.maxKW, todayStats?.maxKWRec?.timestamp);
    const kwMin = findGlobalMin('minKW', 'minKWTime', todayStats?.minKW, todayStats?.minKWRec?.timestamp);

    // PF Avg (ignore <= 0 / negative PF)
    const validHistoricalPfs = historicalUsages.map((u) => u.avgPF || 0).filter((pf) => pf > 0);
    let totalPF = validHistoricalPfs.reduce((sum, pf) => sum + pf, 0);
    let countPF = validHistoricalPfs.length;
    if (todayStats && (todayStats.avgPF || 0) > 0) {
      totalPF += todayStats.avgPF;
      countPF += 1;
    }
    const globalAvgPF = countPF > 0 ? totalPF / countPF : 0;

    return {
      kva: { max: kvaMax.val, maxTime: kvaMax.time, min: kvaMin.val, minTime: kvaMin.time },
      kw: { max: kwMax.val, maxTime: kwMax.time, min: kwMin.val, minTime: kwMin.time },
      avgPF: globalAvgPF
    };
    });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Get Mixed Stats for multiple devices
app.get('/api/analysis/mixed-stats', async (req, res) => {
  try {
    let { deviceIds, fromDate } = req.query;
    if (!deviceIds) return res.status(400).json({ error: 'deviceIds are required' });
    if (!Array.isArray(deviceIds)) deviceIds = [deviceIds];

    const start = fromDate ? new Date(fromDate) : getISTMidnight(new Date());
    const cacheKey = `mixed:${deviceIds.join(',')}:${start.toISOString().slice(0, 10)}`;
    const payload = await getCached(cacheKey, 30000, async () => {
    const todayStart = getISTMidnight(new Date());

    let totalConsumed = 0;
    let totalConsumedKVAh = 0;
    
    let globalMaxKVA = 0;
    let globalMaxKVATime = null;
    let globalMinKVA = null;
    let globalMinKVATime = null;

    let globalMaxKW = 0;
    let globalMaxKWTime = null;
    let globalMinKW = null;
    let globalMinKWTime = null;

    let globalAvgPF = 0;
    let pfCount = 0;

    for (const dId of deviceIds) {
      // Archived
      const summaries = await DailyUsage.find({ deviceId: dId, date: { $gte: start, $lt: todayStart } }).lean();
      for (const s of summaries) {
        totalConsumed += (s.totalKWh || 0);
        totalConsumedKVAh += (s.totalKVAh || 0);

        // Max KVA
        if ((s.maxKVA || 0) > globalMaxKVA) {
          globalMaxKVA = s.maxKVA;
          globalMaxKVATime = s.maxKVATime;
        }
        // Min KVA (excluding 0)
        if (s.minKVA > 0 && (globalMinKVA === null || s.minKVA < globalMinKVA)) {
          globalMinKVA = s.minKVA;
          globalMinKVATime = s.minKVATime;
        }

        // Max KW
        if ((s.maxKW || 0) > globalMaxKW) {
          globalMaxKW = s.maxKW;
          globalMaxKWTime = s.maxKWTime;
        }
        // Min KW (excluding 0)
        if (s.minKW > 0 && (globalMinKW === null || s.minKW < globalMinKW)) {
          globalMinKW = s.minKW;
          globalMinKWTime = s.minKWTime;
        }

        if ((s.avgPF || 0) > 0) {
          globalAvgPF += s.avgPF;
          pfCount++;
        }
      }
      
      // Live Today
      totalConsumed += await calculateTodayConsumption(dId);
      totalConsumedKVAh += await calculateTodayKvaConsumption(dId);
      const liveData = await MeterData.aggregate([
        { $match: { deviceId: dId, timestamp: { $gte: todayStart } } },
        { $group: { 
            _id: null, 
            maxKVA: { $max: "$KVA" }, 
            minKVA: { $min: { $cond: [{ $gt: ["$KVA", 0] }, "$KVA", 700000] } },
            maxKW: { $max: "$KW" }, 
            minKW: { $min: { $cond: [{ $gt: ["$KW", 0] }, "$KW", 700000] } },
            avgPF: { $avg: { $cond: [{ $gt: ["$PF", 0] }, "$PF", null] } } 
        } }
      ]);

      if (liveData.length > 0) {
        const live = liveData[0];
        if (live.minKVA === 700000) live.minKVA = 0;
        if (live.minKW === 700000) live.minKW = 0;

        // Max KVA
        if (live.maxKVA > globalMaxKVA) {
          globalMaxKVA = live.maxKVA;
          const rec = await MeterData.findOne({ deviceId: dId, timestamp: { $gte: todayStart }, KVA: live.maxKVA }).sort({ timestamp: 1 }).lean();
          globalMaxKVATime = rec ? rec.timestamp : new Date();
        }
        // Min KVA
        if (live.minKVA > 0 && (globalMinKVA === null || live.minKVA < globalMinKVA)) {
          globalMinKVA = live.minKVA;
          const rec = await MeterData.findOne({ deviceId: dId, timestamp: { $gte: todayStart }, KVA: live.minKVA }).sort({ timestamp: 1 }).lean();
          globalMinKVATime = rec ? rec.timestamp : new Date();
        }

        // Max KW
        if (live.maxKW > globalMaxKW) {
          globalMaxKW = live.maxKW;
          const rec = await MeterData.findOne({ deviceId: dId, timestamp: { $gte: todayStart }, KW: live.maxKW }).sort({ timestamp: 1 }).lean();
          globalMaxKWTime = rec ? rec.timestamp : new Date();
        }
        // Min KW
        if (live.minKW > 0 && (globalMinKW === null || live.minKW < globalMinKW)) {
          globalMinKW = live.minKW;
          const rec = await MeterData.findOne({ deviceId: dId, timestamp: { $gte: todayStart }, KW: live.minKW }).sort({ timestamp: 1 }).lean();
          globalMinKWTime = rec ? rec.timestamp : new Date();
        }

        if ((live.avgPF || 0) > 0) {
          globalAvgPF += live.avgPF;
          pfCount++;
        }
      }
    }

    return {
      totalConsumedKWh: totalConsumed,
      totalConsumedKVAh: totalConsumedKVAh,
      avgPF: pfCount > 0 ? globalAvgPF / pfCount : 0,
      kva: { 
        max: globalMaxKVA, 
        maxTime: globalMaxKVATime,
        min: globalMinKVA || 0,
        minTime: globalMinKVATime
      },
      kw: {
        max: globalMaxKW,
        maxTime: globalMaxKWTime,
        min: globalMinKW || 0,
        minTime: globalMinKWTime
      }
    };
    });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Get Consumption for a specific date range
app.get('/api/analysis/range-usage', async (req, res) => {
  try {
    const { deviceId: rawDeviceId, fromDate, toDate } = req.query;
    if (!rawDeviceId || !fromDate || !toDate) {
      return res.status(400).json({ error: 'deviceId, fromDate, and toDate are required' });
    }
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const start = getISTMidnight(fromDate);
    const end = getISTEndOfDay(toDate);
    const cacheKey = `range:${deviceId}:${start.toISOString().slice(0, 10)}:${end.toISOString().slice(0, 10)}`;
    const payload = await getCached(cacheKey, 30000, async () => {
    const todayStart = getISTMidnight(new Date());

    // 1. Get archived totals for the range
    let usages = await DailyUsage.find({
      deviceId,
      date: { $gte: start, $lte: end }
    }).lean();

    // 1.1 Fallback: If no summaries found but range is recent, calculate consumption live
    if (usages.length === 0 && end < todayStart) {
      const dayDiff = Math.ceil((end - start) / (700 * 60 * 60 * 24)) + 1;
      if (dayDiff <= 3) {
        const fallbackData = [];
        for (let i = 0; i < dayDiff; i++) {
          const d = new Date(start);
          d.setDate(d.getDate() + i);
          const stats = await calculateHistoricalDayStats(deviceId, d);
          if (stats) fallbackData.push(stats);
        }
        usages = fallbackData;
      }
    }

    let totalConsumed = usages.reduce((sum, u) => sum + (u.totalKWh || 0), 0);
    let totalKVaConsumed = usages.reduce((sum, u) => sum + (u.totalKVAh || 0), 0);

    // 2. If end date includes today, add live today consumption
    if (end >= todayStart) {
      totalConsumed += await calculateTodayConsumption(deviceId);
      totalKVaConsumed += await calculateTodayKvaConsumption(deviceId);
    }

    return { totalKWhConsumed: totalConsumed, totalKVaConsumed: totalKVaConsumed };
    });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Get Monthly Consumption
app.get('/api/analysis/monthly-usage', async (req, res) => {
  try {
    const { deviceId: rawDeviceId } = req.query;
    if (!rawDeviceId) return res.status(400).json({ error: 'deviceId is required' });
    const deviceId = resolveSourceDeviceId(rawDeviceId);

    const formattedData = await getCached(`monthly:${deviceId}`, 60000, async () => {

    const monthlyData = await DailyUsage.aggregate([
      { $match: { deviceId } },
      { $group: {
        _id: {
          year: { $year: { date: "$date", timezone: "Asia/Kolkata" } },
          month: { $month: { date: "$date", timezone: "Asia/Kolkata" } }
        },
        totalKWh: { $sum: "$totalKWh" },
        totalKVAh: { $sum: "$totalKVAh" },
        maxKVA: { $max: "$maxKVA" },
        maxKW: { $max: "$maxKW" },
        avgPF: { $avg: { $cond: [{ $gt: ["$avgPF", 0] }, "$avgPF", null] } }
      }},
      { $sort: { "_id.year": -1, "_id.month": -1 } }
    ]);

    // Format for easier consumption
    const formattedData = monthlyData.map(d => ({
      year: d._id.year,
      month: d._id.month,
      totalKWh: d.totalKWh,
      totalKVAh: d.totalKVAh || 0,
      maxKVA: d.maxKVA || 0,
      maxKW: d.maxKW || 0,
      avgPF: d.avgPF || 0
    }));

    // Add current month's live data (using IST calendar year/month)
    const now = new Date();
    const istDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const [istYearStr, istMonthStr] = istDateStr.split('-');
    const currentYear = parseInt(istYearStr, 10);
    const currentMonth = parseInt(istMonthStr, 10);

    let currentMonthEntry = formattedData.find(d => d.year === currentYear && d.month === currentMonth);
    const liveKwhToday = await calculateTodayConsumption(deviceId);
    const liveKvahToday = await calculateTodayKvaConsumption(deviceId);

    // Let's get today's stats to update live month's max and avg PF
    const todayStart = getISTMidnight(new Date());
    const todayStats = await MeterData.aggregate([
      { $match: { deviceId, timestamp: { $gte: todayStart } } },
      { $group: {
        _id: null,
        avgPF: { $avg: { $cond: [{ $gt: ["$PF", 0] }, "$PF", null] } },
        maxKVA: { $max: "$KVA" },
        maxKW: { $max: "$KW" }
      }}
    ]);
    
    const todayMaxKVA = todayStats.length > 0 ? (todayStats[0].maxKVA || 0) : 0;
    const todayMaxKW = todayStats.length > 0 ? (todayStats[0].maxKW || 0) : 0;
    const todayAvgPF = todayStats.length > 0 ? (todayStats[0].avgPF || 0) : 0;

    if (currentMonthEntry) {
      currentMonthEntry.totalKWh += liveKwhToday;
      currentMonthEntry.totalKVAh += liveKvahToday;
      if (todayMaxKVA > currentMonthEntry.maxKVA) currentMonthEntry.maxKVA = todayMaxKVA;
      if (todayMaxKW > currentMonthEntry.maxKW) currentMonthEntry.maxKW = todayMaxKW;
      
      // Recompute simple average PF for current month (ignore <= 0 / negative PF):
      const startOfMonth = getISTStartOfMonth(now);
      const thisMonthDailies = await DailyUsage.find({ deviceId, date: { $gte: startOfMonth, $lt: todayStart } }).lean();
      const validMonthPfs = thisMonthDailies.map((u) => u.avgPF || 0).filter((pf) => pf > 0);
      if (todayAvgPF > 0) validMonthPfs.push(todayAvgPF);
      currentMonthEntry.avgPF = validMonthPfs.length > 0
        ? validMonthPfs.reduce((sum, pf) => sum + pf, 0) / validMonthPfs.length
        : 0;
    } else {
      formattedData.unshift({
        year: currentYear,
        month: currentMonth,
        totalKWh: liveKwhToday,
        totalKVAh: liveKvahToday,
        maxKVA: todayMaxKVA,
        maxKW: todayMaxKW,
        avgPF: todayAvgPF
      });
    }

    return formattedData;
    });
    res.json(formattedData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/profile', verifyToken, async (req, res) => {
  try {
    const User = require('./models/User');
    const user = await User.findOne({ email: req.user.email.toLowerCase() });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 8000;
server.listen(PORT, () => {
  console.log(`🚀 Rice Mill Server v2.1 (EMS1) listening on port ${PORT}`);
});
