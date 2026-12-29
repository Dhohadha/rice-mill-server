const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Device = require('../models/Device');
const DeviceToken = require('../models/DeviceToken');
const MeterData = require('../models/MeterData');
const admin = require('firebase-admin');
const { verifyToken, requireAdmin } = require('../middleware/auth');

function toPlainMeterNames(raw) {
  if (!raw) return {};
  if (raw instanceof Map) return Object.fromEntries(raw.entries());
  if (typeof raw === 'object') return { ...raw };
  return {};
}

function normalizeDeviceType(rawType) {
  if (rawType === 'APFC' || rawType === 'MS') return rawType;
  return 'EMS';
}

async function buildEnrichedUserObj(user) {
  const userObj = user.toObject({ flattenMaps: true });
  userObj.meterNames = toPlainMeterNames(userObj.meterNames);

  if (user.isSharedUser && user.mainUserEmail) {
    const mainUser = await User.findOne({ email: user.mainUserEmail.toLowerCase() });
    if (mainUser) {
      userObj.millName = mainUser.millName;
      const mainObj = mainUser.toObject({ flattenMaps: true });
      userObj.meterNames = toPlainMeterNames(mainObj.meterNames);
    }
  }

  const dualMeterDevices = [];
  const deviceConfigs = [];
  const assignedList = (userObj.assignedDevices || []).map(d => String(d || '').trim()).filter(Boolean);
  const devicesMeta = assignedList.length > 0
    ? await Device.find({ deviceId: { $in: assignedList } }).select('deviceId deviceName capacitorCount isActive deviceType').lean()
    : [];
  const devMap = {};
  devicesMeta.forEach(d => { devMap[d.deviceId] = d; });

  for (const trimmed of assignedList) {
    const meta = devMap[trimmed];
    deviceConfigs.push({
      deviceId: trimmed,
      deviceName: meta?.deviceName || 'Rice Mill',
      capacitorCount: meta?.capacitorCount ?? 10,
      isActive: meta?.isActive ?? true,
      deviceType: meta?.deviceType || 'EMS',
    });
    if (await MeterData.exists({ deviceId: `${trimmed}__M2` })) {
      dualMeterDevices.push(trimmed);
    }
  }
  userObj.deviceConfigs = deviceConfigs;
  userObj.dualMeterDevices = dualMeterDevices;
  return userObj;
}

// Register or get user profile (called after Firebase login)
router.post('/sync', verifyToken, async (req, res) => {
  try {
    const { name, email, uid } = req.user;
    
    let user = await User.findOne({ email: email.toLowerCase() });
    
    if (!user) {
      // Check if this is the very first user in the system to allow Admin setup
      const count = await User.countDocuments();
      if (count === 0) {
        user = new User({
          uid,
          name: name || email.split('@')[0],
          email: email.toLowerCase(),
          role: 'Admin',
          assignedDevices: ['RICE_MILL_001']
        });
        await user.save();
      } else {
        // Automatically register as a Guest user
        user = new User({
          uid,
          name: name || email.split('@')[0],
          email: email.toLowerCase(),
          role: 'Guest',
          assignedDevices: []
        });
        await user.save();
        console.log(`👤 New Guest user registered: ${email}`);
      }
    } else {
      // Update UID if it was pre-registered by email
      if (user.uid === user.email) {
        user.uid = uid;
        await user.save();
      }
    }

    // If revoked user now has pending invitations from a new owner, clear the revoked flag
    // so they can see and accept the invite instead of being stuck on the revoked screen
    if (user.accessRevoked && user.pendingInvitations && user.pendingInvitations.length > 0) {
      user.accessRevoked = false;
      user.revokedBy = null;
      await user.save();
    }

    // If revoked user has active assigned devices, clear the revoked flag
    if (user.accessRevoked && user.assignedDevices && user.assignedDevices.length > 0) {
      user.accessRevoked = false;
      user.revokedBy = null;
      await user.save();
    }
    
    if (!user.isSharedUser && (!user.millName || user.millName.trim().length === 0) && user.assignedDevices && user.assignedDevices.length > 0) {
      const dev = await Device.findOne({ deviceId: user.assignedDevices[0] });
      if (dev && dev.deviceName) {
        user.millName = dev.deviceName;
        await user.save();
      }
    }

    const userObj = await buildEnrichedUserObj(user);
    res.json({ ...userObj, isRegistered: true });
  } catch (err) {
    console.error('Error syncing user:', err);
    res.status(500).json({ error: err.message });
  }
});

// Authenticated Route: Update self profile (name, phone, millName)
router.put('/profile/update', verifyToken, async (req, res) => {
  try {
    const user = await User.findOne({
      $or: [
        { uid: req.user.uid },
        { email: req.user.email ? req.user.email.toLowerCase() : '' }
      ]
    });
    if (!user) return res.status(404).json({ message: 'User not found' });

    if (req.user.uid && user.uid !== req.user.uid) {
      user.uid = req.user.uid;
    }

    const { name, phone, millName } = req.body;
    if (name) user.name = name;
    if (phone) user.phone = phone;
    // Only allow updating millName if not a shared user (shared users inherit the owner's millName)
    if (millName !== undefined && !user.isSharedUser) {
      user.millName = millName;
      if (user.assignedDevices && user.assignedDevices.length > 0) {
        await Device.updateMany(
          { deviceId: { $in: user.assignedDevices } },
          { $set: { deviceName: millName } }
        );
      }
    }

    await user.save();
    
    const userObj = await buildEnrichedUserObj(user);
    res.json({ message: 'Profile updated successfully', user: userObj });
  } catch (err) {
    console.error('Error updating profile:', err);
    res.status(500).json({ error: err.message });
  }
});

// Authenticated Route: Set or rename custom names for meters (e.g., Meter 1 / Meter 2)
router.put('/meter-names', verifyToken, async (req, res) => {
  try {
    const user = await User.findOne({
      $or: [
        { uid: req.user.uid },
        { email: req.user.email ? req.user.email.toLowerCase() : '' }
      ]
    });
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.isSharedUser || user.role === 'Guest') {
      return res.status(403).json({ error: 'Only device owners can rename meters' });
    }

    const { meterId, name } = req.body;
    if (!meterId || typeof meterId !== 'string') {
      return res.status(400).json({ error: 'meterId is required' });
    }

    const trimmedId = meterId.trim();
    const baseId = trimmedId.endsWith('__M2') ? trimmedId.slice(0, -4) : trimmedId;
    const assigned = (user.assignedDevices || []).map(d => String(d).trim());
    if (!assigned.includes(baseId)) {
      return res.status(403).json({ error: 'Unauthorized device' });
    }

    if (!user.meterNames) {
      user.meterNames = new Map();
    }
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (trimmedName) {
      user.meterNames.set(trimmedId, trimmedName);
    } else {
      user.meterNames.delete(trimmedId);
    }
    user.markModified('meterNames');
    await user.save();

    const userObj = await buildEnrichedUserObj(user);
    res.json({ message: 'Meter name updated successfully', user: userObj });
  } catch (err) {
    console.error('Error updating meter name:', err);
    res.status(500).json({ error: err.message });
  }
});

// Helper to get hierarchical user data
async function getHierarchicalUser(email) {
  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user) return null;
  const userObj = user.toObject();
  if (!user.isSharedUser) {
    userObj.subUsers = await User.find({ mainUserEmail: user.email });
  }
  if (userObj.assignedDevices && userObj.assignedDevices.length > 0) {
    const devicesMeta = await Device.find({ deviceId: { $in: userObj.assignedDevices } });
    const devMap = {};
    devicesMeta.forEach(d => {
      devMap[d.deviceId] = {
        deviceName: d.deviceName || 'Rice Mill',
        capacitorCount: d.capacitorCount !== undefined ? d.capacitorCount : 10,
        isActive: d.isActive !== undefined ? d.isActive : true,
        deviceType: d.deviceType || 'EMS'
      };
    });
    userObj.deviceConfigs = userObj.assignedDevices.map(id => ({
      deviceId: id,
      deviceName: devMap[id] ? devMap[id].deviceName : 'Rice Mill',
      capacitorCount: devMap[id] ? devMap[id].capacitorCount : 10,
      isActive: devMap[id] ? devMap[id].isActive : true,
      deviceType: devMap[id] ? devMap[id].deviceType : 'EMS'
    }));
  } else {
    userObj.deviceConfigs = [];
  }
  return userObj;
}

// Admin Route: List all known devices (with deviceName & assigned users) for Devices tab and assignment
router.get('/devices/catalog', async (req, res) => {
  try {
    const [devices, users] = await Promise.all([
      Device.find({})
        .select('deviceId deviceName deviceType capacitorCount isActive -_id')
        .sort({ deviceName: 1, deviceId: 1 })
        .lean(),
      User.find({})
        .select('email name isSharedUser assignedDevices -_id')
        .lean()
    ]);

    const usersByDevice = {};
    for (const u of users) {
      for (const rawId of (u.assignedDevices || [])) {
        const dId = String(rawId || '').trim();
        if (!dId) continue;
        if (!usersByDevice[dId]) usersByDevice[dId] = [];
        usersByDevice[dId].push({
          email: u.email,
          name: u.name || u.email,
          isSharedUser: Boolean(u.isSharedUser)
        });
      }
    }

    const enriched = devices.map((d) => ({
      ...d,
      assignedUsers: usersByDevice[d.deviceId] || []
    }));
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Update a device globally from the Devices tab
router.put('/devices/:deviceId', async (req, res) => {
  try {
    const trimmedOldId = req.params.deviceId.trim();
    const { newDeviceId, deviceName, capacitorCount, isActive, deviceType } = req.body;
    const trimmedNewId = newDeviceId ? String(newDeviceId).trim() : trimmedOldId;

    if (trimmedNewId && trimmedNewId !== trimmedOldId) {
      await User.updateMany(
        { assignedDevices: trimmedOldId },
        { $set: { 'assignedDevices.$': trimmedNewId } }
      );
      await Device.updateMany({ deviceId: trimmedOldId }, { $set: { deviceId: trimmedNewId } });
      const MeterData = require('../models/MeterData');
      await MeterData.updateMany({ deviceId: trimmedOldId }, { $set: { deviceId: trimmedNewId } });
      const DailyUsage = require('../models/DailyUsage');
      await DailyUsage.updateMany({ deviceId: trimmedOldId }, { $set: { deviceId: trimmedNewId } });
      const CapacitorState = require('../models/CapacitorState');
      await CapacitorState.updateMany({ deviceId: trimmedOldId }, { $set: { deviceId: trimmedNewId } });
    }

    const updates = {};
    if (deviceName !== undefined) updates.deviceName = String(deviceName).trim();
    if (capacitorCount !== undefined) updates.capacitorCount = parseInt(capacitorCount, 10);
    if (isActive !== undefined) updates.isActive = Boolean(isActive);
    if (deviceType !== undefined) updates.deviceType = normalizeDeviceType(deviceType);

    const updated = await Device.findOneAndUpdate(
      { deviceId: trimmedNewId },
      { $set: updates },
      { upsert: true, returnDocument: 'after' }
    ).lean();

    res.json({ message: 'Device updated successfully', device: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Register a new user
router.post('/register', async (req, res) => {
  try {
    const { name, phone, email, deviceId, millName, capacitorCount, deviceType } = req.body;
    let normalizedEmail = email.toLowerCase();
    
    let user = await User.findOne({ email: normalizedEmail });
    if (user) {
      return res.status(400).json({ message: 'A user with this email already exists in the system.' });
    }

    const trimmedDevId = deviceId ? deviceId.trim() : '';

    user = new User({
      uid: normalizedEmail, // Temporary UID until they sign in
      name,
      phone,
      email: normalizedEmail,
      role: 'User',
      millName: millName || '',
      assignedDevices: trimmedDevId ? [trimmedDevId] : []
    });
    await user.save();

    if (trimmedDevId) {
      const capsCount = parseInt(capacitorCount, 10) || 10;
      const devType = normalizeDeviceType(deviceType);
      await Device.findOneAndUpdate(
        { deviceId: trimmedDevId },
        { $set: { capacitorCount: capsCount, deviceType: devType } },
        { upsert: true, returnDocument: 'after' }
      );
    }
    
    const updatedUser = await getHierarchicalUser(normalizedEmail);
    res.status(201).json({ message: 'User registered successfully', user: updatedUser });
  } catch (error) {
    res.status(500).json({ message: 'Error registering user' });
  }
});

// Admin Route: Update device config (such as capacitor count)
router.put('/devices/:deviceId/config', async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { capacitorCount } = req.body;
    const count = parseInt(capacitorCount, 10);
    if (isNaN(count) || count < 1 || count > 12) {
      return res.status(400).json({ error: 'Capacitor count must be between 1 and 12' });
    }
    const device = await Device.findOneAndUpdate(
      { deviceId: deviceId.trim() },
      { $set: { capacitorCount: count } },
      { upsert: true, returnDocument: 'after' }
    );
    res.json({ message: 'Device configuration updated', device });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Get hierarchical user data (Owners and their Shared Users)
router.get('/', async (req, res) => {
  try {
    // Self-healing: Ensure any user with a populated mainUserEmail has isSharedUser set to true
    await User.updateMany(
      { mainUserEmail: { $exists: true, $ne: null, $ne: "" }, isSharedUser: { $ne: true } },
      { $set: { isSharedUser: true } }
    );

    // 1. Fetch all users
    const allUsers = await User.find();
    
    // 2. Separate into Owners and Shared Users
    // An owner is anyone who is NOT a shared user and has at least one device (or is an Admin)
    const owners = allUsers.filter(u => !u.isSharedUser && u.role !== 'Guest');
    const sharedUsers = allUsers.filter(u => u.isSharedUser);

    // 3. Nest Shared Users under their respective Owners
    const hierarchicalData = await Promise.all(owners.map(async owner => {
      const ownerObj = owner.toObject();
      ownerObj.subUsers = sharedUsers.filter(u => u.mainUserEmail === owner.email);
      if (ownerObj.assignedDevices && ownerObj.assignedDevices.length > 0) {
        const devicesMeta = await Device.find({ deviceId: { $in: ownerObj.assignedDevices } });
        const devMap = {};
        devicesMeta.forEach(d => {
          devMap[d.deviceId] = {
            deviceName: d.deviceName || 'Rice Mill',
            capacitorCount: d.capacitorCount !== undefined ? d.capacitorCount : 10,
            isActive: d.isActive !== undefined ? d.isActive : true,
            deviceType: d.deviceType || 'EMS'
          };
        });
        ownerObj.deviceConfigs = ownerObj.assignedDevices.map(id => ({
          deviceId: id,
          deviceName: devMap[id] ? devMap[id].deviceName : 'Rice Mill',
          capacitorCount: devMap[id] ? devMap[id].capacitorCount : 10,
          isActive: devMap[id] ? devMap[id].isActive : true,
          deviceType: devMap[id] ? devMap[id].deviceType : 'EMS'
        }));
      } else {
        ownerObj.deviceConfigs = [];
      }
      return ownerObj;
    }));

    res.json(hierarchicalData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Get details of a single user (Owner or Shared User)
router.get('/:email', async (req, res) => {
  try {
    const { email } = req.params;
    const user = await getHierarchicalUser(email);
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Add device to user (supports assigning by deviceId or deviceName, and setting deviceName)
router.post('/:email/devices', async (req, res) => {
  try {
    const { email } = req.params;
    const rawIdentifier = req.body.deviceId ? req.body.deviceId.trim() : '';
    const requestedName = typeof req.body.deviceName === 'string' ? req.body.deviceName.trim() : '';
    const capacitorCount = req.body.capacitorCount ? parseInt(req.body.capacitorCount, 10) : 10;
    const deviceType = normalizeDeviceType(req.body.deviceType);
    if (!rawIdentifier && !requestedName) {
      return res.status(400).json({ error: 'deviceId or deviceName is required' });
    }

    let deviceId = rawIdentifier;
    if (rawIdentifier) {
      const byId = await Device.findOne({ deviceId: rawIdentifier }).lean();
      if (!byId) {
        const escaped = rawIdentifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const byName = await Device.findOne({ deviceName: new RegExp(`^${escaped}$`, 'i') }).lean();
        if (byName) deviceId = byName.deviceId;
      }
    } else {
      const escaped = requestedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const byName = await Device.findOne({ deviceName: new RegExp(`^${escaped}$`, 'i') }).lean();
      if (!byName) return res.status(404).json({ error: `No device found with name "${requestedName}"` });
      deviceId = byName.deviceId;
    }

    let user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.status(404).json({ message: 'User not found' });

    let modified = false;
    if (!user.assignedDevices.includes(deviceId)) {
      user.assignedDevices.push(deviceId);
      modified = true;
    }

    const deviceUpdates = { capacitorCount, deviceType };
    if (requestedName) {
      deviceUpdates.deviceName = requestedName;
    }

    // Save capacitor count, deviceType & optional deviceName for device
    await Device.findOneAndUpdate(
      { deviceId },
      { $set: deviceUpdates },
      { upsert: true, returnDocument: 'after' }
    );

    // If access was previously revoked, clear it now that a device is assigned
    if (user.accessRevoked) {
      user.accessRevoked = false;
      user.revokedBy = null;
      modified = true;
    }

    if (modified) {
      await user.save();
    }
    const updatedUser = await getHierarchicalUser(email);
    res.json({ message: 'Device added successfully', user: updatedUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Edit details of an assigned device (ID, name, capacitorCount, isActive, deviceType)
router.put('/:email/devices/:oldDeviceId', async (req, res) => {
  try {
    const { email, oldDeviceId } = req.params;
    const { newDeviceId, deviceName, capacitorCount, isActive, deviceType } = req.body;
    const trimmedOldId = oldDeviceId.trim();
    const trimmedNewId = newDeviceId ? newDeviceId.trim() : trimmedOldId;

    let user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.status(404).json({ message: 'User not found' });

    // 1. If device ID is being renamed
    if (trimmedNewId !== trimmedOldId) {
      // Update in owner's assignedDevices
      user.assignedDevices = user.assignedDevices.map(id => id.trim() === trimmedOldId ? trimmedNewId : id);
      await user.save();

      // Update in any other users (e.g. shared users)
      await User.updateMany(
        { assignedDevices: trimmedOldId },
        { $set: { "assignedDevices.$": trimmedNewId } }
      );

      // Update Device model
      await Device.updateMany(
        { deviceId: trimmedOldId },
        { $set: { deviceId: trimmedNewId } }
      );

      // Update MeterData model
      const MeterData = require('../models/MeterData');
      await MeterData.updateMany(
        { deviceId: trimmedOldId },
        { $set: { deviceId: trimmedNewId } }
      );

      // Update CapacitorState model
      const CapacitorState = require('../models/CapacitorState');
      await CapacitorState.updateMany(
        { deviceId: trimmedOldId },
        { $set: { deviceId: trimmedNewId } }
      );
    }

    // 2. Update Device settings (name, capacitorCount, isActive, deviceType)
    const updates = {};
    if (deviceName !== undefined) updates.deviceName = deviceName;
    if (capacitorCount !== undefined) updates.capacitorCount = parseInt(capacitorCount, 10);
    if (isActive !== undefined) updates.isActive = Boolean(isActive);
    if (deviceType !== undefined) updates.deviceType = normalizeDeviceType(deviceType);

    await Device.findOneAndUpdate(
      { deviceId: trimmedNewId },
      { $set: updates },
      { upsert: true, returnDocument: 'after' }
    );

    if (deviceName !== undefined && user && !user.isSharedUser) {
      user.millName = deviceName;
      await user.save();
    }

    const updatedUser = await getHierarchicalUser(email);
    res.json({ message: 'Device details updated successfully', user: updatedUser });
  } catch (err) {
    console.error('Error updating device details:', err);
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Remove device from user
router.delete('/:email/devices/:deviceId', async (req, res) => {
  try {
    const { email, deviceId } = req.params;
    const trimmedDeviceId = deviceId ? deviceId.trim() : '';
    let user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.assignedDevices = user.assignedDevices.filter(id => id.trim() !== trimmedDeviceId);
    await user.save();
    const updatedUser = await getHierarchicalUser(email);
    res.json({ message: 'Device removed successfully', user: updatedUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Admin share access
router.post('/:email/share', async (req, res) => {
  try {
    const { email } = req.params;
    const { sharedEmail } = req.body;
    let owner = await User.findOne({ email: email.toLowerCase() });
    if (!owner) return res.status(404).json({ message: 'Owner user not found' });

    let sharedUser = await User.findOne({ email: sharedEmail.toLowerCase() });
    if (sharedUser) {
      owner.assignedDevices.forEach(d => {
        if (!sharedUser.assignedDevices.includes(d)) sharedUser.assignedDevices.push(d);
      });
      sharedUser.isSharedUser = true;
      sharedUser.mainUserEmail = owner.email;
      // Clear access revoked flag if they are being shared with again
      sharedUser.accessRevoked = false;
      sharedUser.revokedBy = null;
      await sharedUser.save();
    } else {
      sharedUser = new User({
        uid: sharedEmail.toLowerCase(),
        name: 'Shared User',
        email: sharedEmail.toLowerCase(),
        assignedDevices: [...owner.assignedDevices],
        isSharedUser: true,
        mainUserEmail: owner.email
      });
      await sharedUser.save();
    }

    if (!owner.sharedWith.includes(sharedEmail.toLowerCase())) {
      owner.sharedWith.push(sharedEmail.toLowerCase());
      await owner.save();
    }
    const updatedOwner = await getHierarchicalUser(email);
    res.json({ message: 'Access shared successfully', sharedUser, owner: updatedOwner });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Revoke shared access
router.delete('/:email/share/:sharedEmail', async (req, res) => {
  try {
    const { email, sharedEmail } = req.params;
    let owner = await User.findOne({ email: email.toLowerCase() });
    if (!owner) return res.status(404).json({ message: 'Owner user not found' });

    let sharedUser = await User.findOne({ email: sharedEmail.toLowerCase() });
    if (sharedUser) {
      // Remove owner's devices from shared user
      sharedUser.assignedDevices = sharedUser.assignedDevices.filter(d => !owner.assignedDevices.includes(d));
      
      // If they have no more devices, they might not need to be a shared user anymore
      // or we can just update the status if this was their main source of access
      if (sharedUser.mainUserEmail === owner.email) {
        sharedUser.isSharedUser = false;
        sharedUser.mainUserEmail = null;
      }
      await sharedUser.save();
    }

    // Remove from owner's sharedWith list
    owner.sharedWith = owner.sharedWith.filter(e => e !== sharedEmail.toLowerCase());
    await owner.save();

    const updatedOwner = await getHierarchicalUser(email);
    res.json({ message: 'Access revoked successfully', owner: updatedOwner });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Delete user
router.delete('/:email', async (req, res) => {
  try {
    const { email } = req.params;
    const user = await User.findOneAndDelete({ email: email.toLowerCase() });
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Also clean up references in other users' sharedWith lists
    await User.updateMany(
      { sharedWith: email.toLowerCase() },
      { $pull: { sharedWith: email.toLowerCase() } }
    );

    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Route: Update user profile
router.put('/:email', async (req, res) => {
  try {
    const { email } = req.params;
    const { name, phone, newEmail, millName, role } = req.body;
    
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.status(404).json({ message: 'User not found' });

    if (name) user.name = name;
    if (phone) user.phone = phone;
    if (millName) user.millName = millName;
    if (role) user.role = role;
    
    // Clear access revoked flag if the admin is updating the profile
    if (user.accessRevoked) {
      user.accessRevoked = false;
      user.revokedBy = null;
    }
    
    if (newEmail && newEmail.toLowerCase() !== user.email) {
      const normalizedNewEmail = newEmail.toLowerCase();
      // Check if new email is already taken
      const existing = await User.findOne({ email: normalizedNewEmail });
      if (existing) return res.status(400).json({ message: 'New email is already in use' });
      
      const oldEmail = user.email;
      user.email = normalizedNewEmail;

      // Update references in sharedWith lists
      await User.updateMany(
        { sharedWith: oldEmail },
        { $set: { "sharedWith.$": normalizedNewEmail } }
      );
    }

    await user.save();
    const updatedUser = await getHierarchicalUser(user.email);
    res.json({ message: 'User updated successfully', user: updatedUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Owner: Revoke shared access from a user
router.delete('/revoke-access/:sharedEmail', verifyToken, async (req, res) => {
  try {
    const owner = await User.findOne({ uid: req.user.uid });
    if (!owner) return res.status(404).json({ error: 'Owner not found' });

    const sharedEmail = req.params.sharedEmail.toLowerCase();

    // Remove from owner's sharedWith list
    owner.sharedWith = owner.sharedWith.filter(e => e !== sharedEmail);
    await owner.save();

    // Update the shared user: remove devices assigned by this owner & mark as revoked
    const sharedUser = await User.findOne({ email: sharedEmail });
    if (sharedUser) {
      // Remove the devices that were shared by this owner
      // We remove all devices if mainUserEmail matches, otherwise just flag it
      if (sharedUser.mainUserEmail === owner.email) {
        sharedUser.assignedDevices = sharedUser.assignedDevices.filter(d => !owner.assignedDevices.includes(d));
        sharedUser.isSharedUser = false;
        sharedUser.mainUserEmail = null;
        sharedUser.role = 'Guest';
      }
      sharedUser.accessRevoked = true;
      sharedUser.revokedBy = owner.email;
      await sharedUser.save();
    }

    res.json({ message: 'Access revoked successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify email before sharing (pre-flight check)
router.post('/verify-email', verifyToken, async (req, res) => {
  try {
    const { emailToShare } = req.body;
    const owner = await User.findOne({ uid: req.user.uid });

    if (!owner) return res.status(404).json({ error: 'Owner not found' });

    // Shared users cannot share access with others
    if (owner.isSharedUser) {
      return res.json({ status: 'no_permission', message: 'Shared users cannot share access with others.' });
    }

    const normalizedEmail = emailToShare.toLowerCase().trim();

    // 1. Cannot share with yourself
    if (normalizedEmail === owner.email) {
      return res.json({ status: 'self', message: 'You cannot share access with yourself.' });
    }

    // 2. Already in your sharedWith list
    const alreadySharedByYou = owner.sharedWith.includes(normalizedEmail);
    if (alreadySharedByYou) {
      return res.json({ status: 'already_shared', message: 'You have already shared access with this email.' });
    }

    // 3. Check if the target user exists in the system at all
    const targetUser = await User.findOne({ email: normalizedEmail });

    if (!targetUser) {
      // Does not exist yet — they will be created as a placeholder. This is safe.
      return res.json({ status: 'new_user', message: 'This user is not registered yet. They will receive the invite when they sign in.', name: null });
    }

    // Block sharing with another owner (someone who has devices and is not a shared user)
    if (targetUser.assignedDevices && targetUser.assignedDevices.length > 0 && !targetUser.isSharedUser) {
      return res.json({ status: 'is_owner', message: 'You cannot share access with another owner.' });
    }

    // 4. Check if the target user is shared by another owner (already has a mainUserEmail that is not this owner)
    const sharedByOtherOwner = targetUser.isSharedUser && targetUser.mainUserEmail && targetUser.mainUserEmail !== owner.email;

    return res.json({
      status: 'ok',
      name: targetUser.name,
      role: targetUser.role,
      sharedByOtherOwner,
      otherOwnerEmail: sharedByOtherOwner ? targetUser.mainUserEmail : null,
      message: sharedByOtherOwner
        ? `This user is already managed by ${targetUser.mainUserEmail}. They can still receive your invite.`
        : `User found: ${targetUser.name}.`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Share device access with another email
router.post('/share', verifyToken, async (req, res) => {
  try {
    const { emailToShare, deviceIds } = req.body;
    const owner = await User.findOne({ uid: req.user.uid });
    
    if (!owner) return res.status(404).json({ error: 'Owner not found' });
    if (owner.isSharedUser) {
      return res.status(403).json({ error: 'Shared users are not allowed to share access with others.' });
    }
    if (!owner.assignedDevices || owner.assignedDevices.length === 0) {
      return res.status(400).json({ error: 'No devices to share' });
    }

    // Use provided deviceIds or default to all if not specified (backward compatibility)
    const devicesToShare = deviceIds && deviceIds.length > 0 
      ? deviceIds 
      : owner.assignedDevices;

    // Validate that the owner actually owns these devices
    const unauthorized = devicesToShare.filter(d => !owner.assignedDevices.includes(d));
    if (unauthorized.length > 0) {
      return res.status(403).json({ error: 'You do not have access to some of these devices' });
    }

    let recipient = await User.findOne({ email: emailToShare.toLowerCase() });
    
    // Block sharing with another owner
    if (recipient && recipient.assignedDevices && recipient.assignedDevices.length > 0 && !recipient.isSharedUser) {
      return res.status(403).json({ error: 'You cannot share access with another owner.' });
    }

    // Create invitation instead of immediate assignment
    const invitation = {
      ownerEmail: owner.email,
      ownerName: owner.name,
      millName: owner.millName,
      devices: devicesToShare
    };

    if (recipient) {
      // Clear revoked flag so they can see the invitation
      recipient.accessRevoked = false;
      recipient.revokedBy = null;
      
      recipient.pendingInvitations.push(invitation);
      await recipient.save();
    } else {
      // Create a placeholder user so they get the invite on first login
      recipient = new User({
        uid: emailToShare.toLowerCase(),
        name: emailToShare.split('@')[0],
        email: emailToShare.toLowerCase(),
        role: 'Guest',
        pendingInvitations: [invitation]
      });
      await recipient.save();
    }

    if (!owner.sharedWith.includes(emailToShare.toLowerCase())) {
      owner.sharedWith.push(emailToShare.toLowerCase());
      await owner.save();
    }

    // Send FCM notification to recipient
    try {
      const tokens = await DeviceToken.find({ userEmail: emailToShare.toLowerCase() });
      if (tokens && tokens.length > 0) {
        const message = {
          data: {
            title: 'New Device Access Invite',
            body: `${owner.name || owner.email} wants to share device access with you.`,
            alertId: 'INVITE'
          },
          tokens: tokens.map(t => t.token)
        };
        await admin.messaging().sendEachForMulticast(message);
      }
    } catch (err) {
      console.error('Error sending invite notification:', err);
    }

    res.json({ message: 'Invitation sent successfully', status: 'pending' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Accept Invitation
router.post('/invitations/accept', verifyToken, async (req, res) => {
  try {
    const { ownerEmail } = req.body;
    const user = await User.findOne({ uid: req.user.uid });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const invite = user.pendingInvitations.find(i => i.ownerEmail === ownerEmail);
    if (!invite) return res.status(404).json({ error: 'Invitation not found' });

    // Add devices
    for (const deviceId of invite.devices) {
      if (!user.assignedDevices.includes(deviceId)) {
        user.assignedDevices.push(deviceId);
      }
    }

    // Upgrade Role and set relations
    user.isSharedUser = true;
    user.mainUserEmail = invite.ownerEmail;
    if (user.role === 'Guest') {
      user.role = 'User';
      user.millName = invite.millName;
    }

    // Clear any previously revoked access flag since user has now accepted a new invite
    user.accessRevoked = false;
    user.revokedBy = null;

    // Remove invite
    user.pendingInvitations = user.pendingInvitations.filter(i => i.ownerEmail !== ownerEmail);
    
    await user.save();
    res.json({ message: 'Invitation accepted', user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Decline Invitation
router.post('/invitations/decline', verifyToken, async (req, res) => {
  try {
    const { ownerEmail } = req.body;
    const user = await User.findOne({ uid: req.user.uid });
    if (!user) return res.status(404).json({ error: 'User not found' });

    user.pendingInvitations = user.pendingInvitations.filter(i => i.ownerEmail !== ownerEmail);
    await user.save();
    res.json({ message: 'Invitation declined' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get shared users details for owner
router.get('/:email/shared-details', verifyToken, async (req, res) => {
  try {
    const { email } = req.params;
    const owner = await User.findOne({ email: email.toLowerCase() });
    if (!owner) return res.status(404).json({ message: 'Owner not found' });

    const sharedUsers = await User.find({ email: { $in: owner.sharedWith } });
    
    const details = sharedUsers.map(u => ({
      email: u.email,
      name: u.name,
      role: u.role,
      status: u.mainUserEmail === owner.email ? 'Accepted' : 'Pending'
    }));

    res.json(details);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});




module.exports = router;
