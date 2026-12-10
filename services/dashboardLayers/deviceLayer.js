const mongoose = require('mongoose');
const Device = require('../../models/device');
const Transaction = require('../../models/transaction');
const Cooperative = require('../../models/cooperative');
const logger = require('../../utils/logger');
const { getKenyaDateString, parseKenyaDate } = require('../../utils/dateUtils');

const DAY_MS = 24 * 60 * 60 * 1000;

const getDevices = async (cooperativeId) => {
  try {
    const cooperative = await Cooperative.findById(cooperativeId);
    if (!cooperative) throw new Error('Cooperative not found');

    logger.info('Fetching devices', { cooperativeId, cooperativeName: cooperative.name });

    const devices = await Device.find({
      cooperativeId,
      revoked: false,
    }).lean();

    if (devices.length === 0) {
      return {
        health: [],
        summary: {
          totalDevices: 0,
          approvedDevices: 0,
          pendingApproval: 0,
          activeDevices: 0,
          inactiveDevices: 0,
          pendingDevices: 0,
          pendingTransactions: 0,
          syncRate: 0,
        },
        degraded: false,
        layerError: null,
      };
    }

    const uuids = devices.map((device) => device.uuid);
    const kenyaDayStart = parseKenyaDate(getKenyaDateString());

    // One aggregate for all device transaction facts rather than N queries.
    const txStats = await Transaction.aggregate([
      {
        $match: {
          cooperativeId: new mongoose.Types.ObjectId(cooperativeId),
          device_id: { $in: uuids },
        },
      },
      {
        $group: {
          _id: '$device_id',
          lastTransaction: { $max: '$timestamp_server' },
          pendingTransactions: {
            $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] },
          },
          todayTransactions: {
            $sum: { $cond: [{ $gte: ['$timestamp_server', kenyaDayStart] }, 1, 0] },
          },
        },
      },
    ]);

    const statsByUuid = new Map(txStats.map((stat) => [stat._id, stat]));

    const healthData = [];
    let approvedDevices = 0;
    let pendingApproval = 0;
    let activeDevices = 0;
    let inactiveDevices = 0;
    let pendingTransactions = 0;

    const now = Date.now();

    for (const device of devices) {
      const stats = statsByUuid.get(device.uuid) || {};
      const lastTransaction = stats.lastTransaction || null;
      const lastActivity = [device.last_seen, device.last_heartbeat_at, lastTransaction]
        .filter(Boolean)
        .map((value) => new Date(value).getTime())
        .reduce((max, value) => Math.max(max, value), 0);

      const hoursSinceSync = lastTransaction
        ? (now - new Date(lastTransaction).getTime()) / 36e5
        : null;
      const hoursSinceActivity = lastActivity ? (now - lastActivity) / 36e5 : null;

      const neverConnected = !device.last_heartbeat_at && !device.last_sync_at && !lastTransaction;

      let healthScore = 100;
      if (hoursSinceActivity === null) healthScore = 40;
      else if (hoursSinceActivity > 48) healthScore = 25;
      else if (hoursSinceActivity > 24) healthScore = 55;
      else if (hoursSinceActivity > 12) healthScore = 75;

      if (stats.pendingTransactions > 5) healthScore -= 15;
      if ((stats.todayTransactions || 0) === 0 && !neverConnected) healthScore -= 10;
      healthScore = Math.max(0, Math.min(100, healthScore));

      let healthStatus = 'healthy';
      if (neverConnected) healthStatus = 'never_connected';
      else if (!device.approved) healthStatus = 'pending_approval';
      else if (healthScore < 50) healthStatus = 'critical';
      else if (healthScore < 75) healthStatus = 'warning';

      if (!device.approved) {
        pendingApproval++;
      } else {
        approvedDevices++;
        if (hoursSinceActivity !== null && hoursSinceActivity <= 24) activeDevices++;
        else inactiveDevices++;
      }

      pendingTransactions += stats.pendingTransactions || 0;

      const deviceName = device.deviceName || `Device ${String(device.uuid || '').slice(-6)}`;
      const lifecycleStatus = device.status || (device.approved ? 'approved' : 'pending_approval');

      healthData.push({
        _id: device._id,
        uuid: device.uuid,
        deviceId: device.uuid,
        deviceName,
        // Legacy display keys kept for the existing administrator screen.
        name: deviceName,
        location: device.hardware_id || 'Not set',
        type: device.platform || 'unknown',
        platform: device.platform || 'unknown',
        deviceModel: device.deviceModel || null,
        manufacturer: device.manufacturer || null,
        androidVersion: device.androidVersion || null,
        hardwareId: device.hardware_id,
        status: lifecycleStatus,
        lifecycleStatus,
        approved: device.approved || false,
        revoked: device.revoked || false,
        created_at: device.created_at,
        last_seen: device.last_seen,
        lastHeartbeatAt: device.last_heartbeat_at || null,
        lastSync: lastTransaction,
        lastSyncAt: device.last_sync_at || null,
        hoursSinceSync: hoursSinceSync !== null ? hoursSinceSync.toFixed(1) : 'Never',
        pendingTransactions: stats.pendingTransactions || 0,
        todayTransactions: stats.todayTransactions || 0,
        healthScore,
        healthStatus,
        neverConnected,
        autoSyncEnabled: !!device.approved && !device.revoked,
      });
    }

    const result = {
      health: healthData.sort((a, b) => b.healthScore - a.healthScore),
      summary: {
        totalDevices: devices.length,
        approvedDevices,
        pendingApproval,
        activeDevices,
        inactiveDevices,
        // Devices awaiting approval (not pending transactions).
        pendingDevices: pendingApproval,
        pendingTransactions,
        syncRate:
          approvedDevices > 0
            ? Number(((activeDevices / approvedDevices) * 100).toFixed(1))
            : 0,
      },
    };

    logger.info('Devices result', { result: result.summary, cooperativeId });

    return result;
  } catch (error) {
    logger.error('Devices error', { error: error.message, coopId: cooperativeId });
    return { ...getDefaultDevices(), degraded: true, layerError: error.message };
  }
};

const getDefaultDevices = () => ({
  health: [],
  summary: {
    totalDevices: 0,
    approvedDevices: 0,
    pendingApproval: 0,
    activeDevices: 0,
    inactiveDevices: 0,
    pendingDevices: 0,
    pendingTransactions: 0,
    syncRate: 0,
  },
});

module.exports = { getDevices };
