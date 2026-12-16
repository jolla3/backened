// services/taskService.js
const mongoose = require('mongoose');
const logger = require('../utils/logger');

// ─── Lazy-load models to avoid circular dependencies ──────────────
const getCooperativeModel = () => require('../models/cooperative');
const getDeviceModel = () => require('../models/device');
const getTransactionModel = () => require('../models/transaction');
const getTaskModel = () => require('../models/task');

const HOUR_MS = 36e5;

const requireCooperative = async (cooperativeId) => {
  const Cooperative = getCooperativeModel();
  const cooperative = await Cooperative.findById(cooperativeId).lean();
  if (!cooperative) throw new Error('Cooperative not found');
  return cooperative;
};

/**
 * Generate device-health tasks for a cooperative.
 *
 * Scans approved devices with a single bounded aggregation instead of one
 * query per device, then upserts deterministic tasks so repeated calls do not
 * create duplicates.
 */
const generateTasks = async (cooperativeId, createdBy = null) => {
  try {
    const cooperative = await requireCooperative(cooperativeId);
    const Device = getDeviceModel();
    const Transaction = getTransactionModel();
    const Task = getTaskModel();

    const devices = await Device.find({
      approved: true,
      revoked: false,
      cooperativeId: cooperative._id,
    })
      .select('uuid last_seen')
      .lean();

    const lastSyncByDevice = await Transaction.aggregate([
      {
        $match: {
          cooperativeId: cooperative._id,
          type: 'milk',
          status: 'completed',
        },
      },
      { $group: { _id: '$device_id', lastSync: { $max: '$timestamp_server' } } },
    ]);
    const lastSyncMap = new Map(
      lastSyncByDevice.map((row) => [String(row._id), row.lastSync])
    );

    const now = Date.now();
    const operations = [];

    for (const device of devices) {
      const lastSync = lastSyncMap.get(device.uuid) || device.last_seen;
      if (!lastSync) {
        operations.push({
          title: `Device ${device.uuid} has never synced`,
          description: 'The approved device has not reported any collection.',
          priority: 'high',
          hours: null,
        });
        continue;
      }
      const hours = (now - new Date(lastSync).getTime()) / HOUR_MS;
      if (hours > 24) {
        operations.push({
          title: `Device ${device.uuid} inactive`,
          description: `Last sync was ${hours.toFixed(0)} hours ago.`,
          priority: hours > 48 ? 'critical' : 'high',
          hours,
        });
      }
    }

    if (operations.length === 0) {
      return [];
    }

    await Task.bulkWrite(
      operations.map((op) => ({
        updateOne: {
          filter: {
            cooperativeId: cooperative._id,
            category: 'device',
            title: op.title,
            status: 'pending',
          },
          update: {
            $setOnInsert: {
              title: op.title,
              description: op.description,
              assignedToType: 'admin',
              assignedTo: createdBy || undefined,
              priority: op.priority,
              status: 'pending',
              category: 'device',
              dueDate: new Date(now + 24 * HOUR_MS),
              cooperativeId: cooperative._id,
              created_by: createdBy || undefined,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false }
    );

    return await Task.find({
      cooperativeId: cooperative._id,
      category: 'device',
      status: 'pending',
    }).sort({ priority: -1, createdAt: -1 }).lean();
  } catch (error) {
    logger.error('Task generation failed', {
      error: error.message,
      cooperativeId: String(cooperativeId),
    });
    throw error;
  }
};

const getTasks = async (status, cooperativeId) => {
  try {
    const cooperative = await requireCooperative(cooperativeId);
    const Task = getTaskModel();
    return await Task.find({ status, cooperativeId: cooperative._id }).sort({
      priority: -1,
      createdAt: -1,
    });
  } catch (error) {
    logger.error('Get tasks failed', {
      error: error.message,
      cooperativeId: String(cooperativeId),
    });
    throw error;
  }
};

const completeTask = async (taskId, cooperativeId) => {
  const cooperative = await requireCooperative(cooperativeId);
  const Task = getTaskModel();
  // Cooperative is part of the write filter, so a task from another tenant can
  // never be completed even if its id is guessed.
  const task = await Task.findOneAndUpdate(
    { _id: taskId, cooperativeId: cooperative._id },
    { $set: { status: 'completed', updatedAt: new Date() } },
    { new: true }
  );
  if (!task) throw new Error('Task not found');
  return task;
};

const escalateTask = async (taskId, cooperativeId) => {
  const cooperative = await requireCooperative(cooperativeId);
  const Task = getTaskModel();
  const task = await Task.findOneAndUpdate(
    { _id: taskId, cooperativeId: cooperative._id },
    {
      $set: { status: 'escalated', escalated: true, updatedAt: new Date() },
      $inc: { escalationCount: 1 },
    },
    { new: true }
  );
  if (!task) throw new Error('Task not found');
  return task;
};

module.exports = { generateTasks, getTasks, completeTask, escalateTask };
