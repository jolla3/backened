const mongoose = require('mongoose');
const Device = require('../models/device');
const Cooperative = require('../models/cooperative');
const gatewayService = require('./gatewayService');
const { getKenyaDateString } = require('../utils/dateUtils');
const logger = require('../utils/logger');

const DAY_MS = 24 * 60 * 60 * 1000;

const registerDevice = async (deviceData) => {
  const {
    deviceId,
    deviceName,
    osBuildId,
    platform,
    hardware_id,
    deviceModel,
    manufacturer,
    androidVersion,
    adminId,
    cooperativeId,
  } = deviceData;

  const cooperative = await Cooperative.findById(cooperativeId);
  if (!cooperative) throw new Error('Cooperative not found');

  const deviceUuid = deviceId || `DEV-${Date.now()}`;

  // Device identity is scoped to the cooperative. A UUID owned by another
  // cooperative must never be re-used or mutated by this tenant.
  let device = await Device.findOne({ uuid: deviceUuid, cooperativeId });

  if (!device) {
    const otherTenant = await Device.findOne({ uuid: deviceUuid }).select('_id cooperativeId').lean();
    if (otherTenant) {
      throw new Error('Device is registered to another cooperative');
    }
  }

  const now = new Date();

  if (device) {
    device.last_seen = now;
    if (deviceName) device.deviceName = deviceName;
    if (osBuildId) device.osBuildId = osBuildId;
    if (platform) device.platform = platform;
    if (hardware_id) device.hardware_id = hardware_id;
    if (deviceModel) device.deviceModel = deviceModel;
    if (manufacturer) device.manufacturer = manufacturer;
    if (androidVersion) device.androidVersion = androidVersion;
    await device.save();
    return device;
  }

  const newDevice = new Device({
    uuid: deviceUuid,
    hardware_id: hardware_id || null,
    deviceName: deviceName || null,
    osBuildId: osBuildId || null,
    platform: platform || 'unknown',
    deviceModel: deviceModel || null,
    manufacturer: manufacturer || null,
    androidVersion: androidVersion || null,
    status: 'pending_approval',
    cooperativeId,
    created_by: adminId,
  });
  try {
    await newDevice.save();
  } catch (error) {
    if (error.code === 11000) {
      const dup = new Error('Device already registered');
      dup.statusCode = 409;
      throw dup;
    }
    throw error;
  }
  return newDevice;
};

const approveDevice = async (deviceId, cooperativeId, audit = {}) => {
  const cooperative = await Cooperative.findById(cooperativeId);
  if (!cooperative) throw new Error('Cooperative not found');

  const device = await Device.findOne({ _id: deviceId, cooperativeId });
  if (!device) throw new Error('Device not found');
  if (device.revoked) throw new Error('Revoked devices cannot be approved');

  // Provision the gateway BEFORE recording approval. A provisioning failure
  // must not leave an approved device without a working gateway.
  const { gateway, secretToken } = await gatewayService.ensureGatewayForDevice(device, audit);

  if (!device.approved) {
    device.approved = true;
    device.status = 'approved';
    await device.save();
  }

  return { device, gateway, secretToken };
};

const revokeDevice = async (deviceId, cooperativeId) => {
  const cooperative = await Cooperative.findById(cooperativeId);
  if (!cooperative) throw new Error('Cooperative not found');

  const device = await Device.findOneAndUpdate(
    { _id: deviceId, cooperativeId },
    {
      $set: {
        revoked: true,
        approved: false,
        status: 'revoked',
        revoked_timestamp: new Date(),
      },
    },
    { new: true }
  );
  if (!device) throw new Error('Device not found');

  await gatewayService.revokeGatewayForDevice(device._id);
  return device;
};

const listDevices = async (cooperativeId, { status, approved, search, limit = 200 } = {}) => {
  const filter = { cooperativeId };
  if (status) filter.status = status;
  if (approved !== undefined) filter.approved = approved === true || approved === 'true';
  if (search) {
    const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    filter.$or = [{ deviceName: regex }, { uuid: regex }, { hardware_id: regex }];
  }

  const devices = await Device.find(filter)
    .sort({ last_seen: -1, created_at: -1 })
    .limit(Math.min(Number(limit) || 200, 500))
    .lean();

  return devices.map((device) => decorateDevice(device));
};

const getDevice = async (deviceId, cooperativeId) => {
  if (!mongoose.Types.ObjectId.isValid(deviceId)) throw new Error('Device not found');
  const device = await Device.findOne({ _id: deviceId, cooperativeId }).lean();
  if (!device) throw new Error('Device not found');
  return decorateDevice(device);
};

const updateDevice = async (deviceId, cooperativeId, data = {}) => {
  const allowed = ['deviceName', 'hardware_id', 'platform', 'deviceModel', 'manufacturer', 'androidVersion'];
  const update = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(data, key)) update[key] = data[key];
  }
  if (Object.keys(update).length === 0) throw new Error('No valid fields to update');

  const device = await Device.findOneAndUpdate(
    { _id: deviceId, cooperativeId },
    { $set: update },
    { new: true, runValidators: true }
  ).lean();
  if (!device) throw new Error('Device not found');
  return decorateDevice(device);
};

const recordHeartbeat = async (deviceUuid, cooperativeId, payload = {}) => {
  const now = new Date();
  const update = {
    $set: {
      last_seen: now,
      last_heartbeat_at: now,
      updated_at: now,
    },
  };
  if (payload && payload.syncCompleted) update.$set.last_sync_at = now;

  const device = await Device.findOneAndUpdate(
    { uuid: deviceUuid, cooperativeId },
    update,
    { new: true }
  ).lean();
  if (!device) throw new Error('Device not found');
  return decorateDevice(device);
};

const touchDevice = async (device) => {
  if (!device?._id) return;
  const now = new Date();
  try {
    await Device.updateOne(
      { _id: device._id },
      {
        $set: {
          last_seen: now,
          last_heartbeat_at: now,
          updated_at: now,
          ...(device.approved && !device.revoked ? { status: 'active' } : {}),
        },
      }
    );
  } catch (error) {
    logger.warn('Device heartbeat update failed', { deviceId: device._id, error: error.message });
  }
};

const markSynced = async (device) => {
  if (!device?._id) return;
  try {
    await Device.updateOne(
      { _id: device._id },
      { $set: { last_sync_at: new Date(), last_seen: new Date() } }
    );
  } catch (error) {
    logger.warn('Device sync timestamp update failed', { deviceId: device._id, error: error.message });
  }
};

const decorateDevice = (device) => ({
  ...device,
  id: device._id,
  name: device.deviceName || `Device ${String(device.uuid || '').slice(-6)}`,
  platform: device.platform || 'unknown',
  online: device.last_seen ? Date.now() - new Date(device.last_seen).getTime() <= DAY_MS : false,
  neverConnected: !device.last_heartbeat_at && !device.last_sync_at,
  todayDate: getKenyaDateString(),
});

module.exports = {
  registerDevice,
  approveDevice,
  revokeDevice,
  listDevices,
  getDevice,
  updateDevice,
  recordHeartbeat,
  touchDevice,
  markSynced,
  decorateDevice,
};
