// controllers/deviceController.js
const deviceService = require('../services/deviceService');
const logger = require('../utils/logger');

const register = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const adminId = req.user.id;
    const {
      deviceId,
      deviceName,
      osBuildId,
      platform,
      hardware_id,
      deviceModel,
      manufacturer,
      androidVersion,
    } = req.body;

    const device = await deviceService.registerDevice({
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
    });

    res.status(201).json(device);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'Device already registered' });
    }
    logger.error('Device registration failed', { error: error.message, stack: error.stack });
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const list = async (req, res) => {
  try {
    const devices = await deviceService.listDevices(req.user.cooperativeId, req.query);
    res.json({ success: true, devices });
  } catch (error) {
    logger.error('Device list failed', { error: error.message, coopId: req.user?.cooperativeId });
    res.status(400).json({ error: error.message });
  }
};

const detail = async (req, res) => {
  try {
    const device = await deviceService.getDevice(req.params.id, req.user.cooperativeId);
    res.json({ success: true, device });
  } catch (error) {
    logger.error('Device detail failed', { error: error.message, coopId: req.user?.cooperativeId });
    res.status(404).json({ error: error.message });
  }
};

const update = async (req, res) => {
  try {
    const device = await deviceService.updateDevice(
      req.params.id,
      req.user.cooperativeId,
      req.body
    );
    res.json({ success: true, device });
  } catch (error) {
    logger.error('Device update failed', { error: error.message, coopId: req.user?.cooperativeId });
    res.status(400).json({ error: error.message });
  }
};

const heartbeat = async (req, res) => {
  try {
    const device = await deviceService.recordHeartbeat(
      req.params.id,
      req.user.cooperativeId,
      req.body
    );
    res.json({ success: true, device });
  } catch (error) {
    logger.error('Device heartbeat failed', { error: error.message, coopId: req.user?.cooperativeId });
    res.status(404).json({ error: error.message });
  }
};

const approve = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const audit = {
      userId: req.user.id,
      ip: req.ip || req.connection.remoteAddress,
    };
    const result = await deviceService.approveDevice(req.params.id, cooperativeId, audit);
    res.json({
      success: true,
      device: result.device,
      gateway: result.gateway,
      secretToken: result.secretToken, // only on first approval
    });
  } catch (error) {
    logger.error('Device approval failed', { error: error.message, coopId: req.user?.cooperativeId });
    res.status(400).json({ error: error.message });
  }
};


const revoke = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const device = await deviceService.revokeDevice(req.params.id, cooperativeId);
    res.json(device);
  } catch (error) {
    logger.error('Device revoke failed', { error: error.message, coopId: req.user?.cooperativeId });
    res.status(400).json({ error: error.message });
  }
};

module.exports = { register, list, detail, update, heartbeat, approve, revoke };
