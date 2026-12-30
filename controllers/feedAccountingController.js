const mongoose = require('mongoose');
const feedAccountingService = require('../services/feedAccountingService');
const feedReturnService = require('../services/feedReturnService');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const logger = require('../utils/logger');

const statusFor = (error, fallback = 400) => error.statusCode || fallback;

const badRequest = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};

const optionalObjectId = (value, label) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (!mongoose.Types.ObjectId.isValid(String(value))) {
    throw badRequest(`Invalid ${label}`);
  }
  return String(value);
};

const optionalInt = (value, label, { min = null, max = null } = {}) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (
    !Number.isInteger(n) ||
    (min != null && n < min) ||
    (max != null && n > max)
  ) {
    throw badRequest(`Invalid ${label}`);
  }
  return n;
};

const parseLimit = (value, fallback, max) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw badRequest('Invalid limit');
  return Math.min(n, max);
};

const optionalEnum = (value, label, allowed) => {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value);
  if (!allowed.includes(normalized)) {
    throw badRequest(`Invalid ${label}`);
  }
  return normalized;
};

const listAllocations = async (req, res) => {
  try {
    const filter = {};
    const farmerId = optionalObjectId(req.query.farmerId, 'farmerId');
    const transactionId = optionalObjectId(req.query.transactionId, 'transactionId');
    if (farmerId) filter.farmerId = farmerId;
    if (transactionId) filter.transactionId = transactionId;

    const status = optionalEnum(req.query.status, 'status', ['PLANNED', 'APPLIED']);
    if (status) filter.status = status;
    const kind = optionalEnum(req.query.kind, 'kind', [
      'ORIGINAL',
      'LATE_RECOVERY',
      'REVERSAL_CREDIT',
    ]);
    if (kind) filter.kind = kind;

    const year = optionalInt(req.query.year, 'year', { min: 2000, max: 2200 });
    const month = optionalInt(req.query.month, 'month', { min: 1, max: 12 });
    if (year !== undefined) filter.year = year;
    if (month !== undefined) filter.month = month;
    if (req.query.originalFeedPeriodKey) {
      filter.originalFeedPeriodKey = String(req.query.originalFeedPeriodKey).slice(0, 64);
    }

    const limit = parseLimit(req.query.limit, 200, 1000);
    const allocations = await feedAccountingService.listAllocations(
      req.user.cooperativeId,
      filter,
      { limit }
    );
    return res.status(200).json({ success: true, allocations, count: allocations.length });
  } catch (error) {
    logger.error('List feed recovery allocations failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const getAllocationBreakdown = async (req, res) => {
  try {
    const match = {
      cooperativeId: mongoose.Types.ObjectId.isValid(req.user.cooperativeId)
        ? new mongoose.Types.ObjectId(req.user.cooperativeId)
        : req.user.cooperativeId,
    };
    const farmerId = optionalObjectId(req.query.farmerId, 'farmerId');
    if (farmerId) match.farmerId = new mongoose.Types.ObjectId(farmerId);

    const year = optionalInt(req.query.year, 'year', { min: 2000, max: 2200 });
    const month = optionalInt(req.query.month, 'month', { min: 1, max: 12 });
    if (year !== undefined) match.year = year;
    if (month !== undefined) match.month = month;

    const status = optionalEnum(req.query.status, 'status', ['PLANNED', 'APPLIED']);
    if (status) match.status = status;
    const kind = optionalEnum(req.query.kind, 'kind', [
      'ORIGINAL',
      'LATE_RECOVERY',
      'REVERSAL_CREDIT',
    ]);
    if (kind) match.kind = kind;

    const rows = await FeedRecoveryAllocation.aggregate([
      { $match: match },
      {
        $group: {
          _id: { year: '$year', month: '$month', kind: '$kind', status: '$status' },
          amount: { $sum: '$amount' },
          delta: { $sum: '$delta' },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1, '_id.kind': 1, '_id.status': 1 } },
    ]);
    const totals = await FeedRecoveryAllocation.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          plannedDelta: { $sum: { $cond: [{ $eq: ['$status', 'PLANNED'] }, '$delta', 0] } },
          appliedDelta: { $sum: { $cond: [{ $eq: ['$status', 'APPLIED'] }, '$delta', 0] } },
          count: { $sum: 1 },
        },
      },
    ]);
    return res.status(200).json({
      success: true,
      breakdown: rows.map((r) => ({
        year: r._id.year,
        month: r._id.month,
        kind: r._id.kind,
        status: r._id.status,
        amount: r.amount,
        delta: r.delta,
        count: r.count,
      })),
      totals: totals[0] || { plannedDelta: 0, appliedDelta: 0, count: 0 },
    });
  } catch (error) {
    logger.error('Feed allocation breakdown failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const createFeedReturn = async (req, res) => {
  try {
    const {
      originalTransactionId,
      originalLineId,
      quantity,
      restockQuantity,
      writeOffQuantity,
      amount,
      refundMethod,
      reason,
      idempotencyKey,
    } = req.body || {};
    const result = await feedReturnService.createFeedReturn({
      originalTransactionId,
      originalLineId,
      quantity,
      restockQuantity,
      writeOffQuantity,
      amount,
      refundMethod,
      reason,
      idempotencyKey:
        idempotencyKey || req.get('x-idempotency-key') || req.get('x-request-id'),
      createdBy: req.user.id,
      cooperativeId: req.user.cooperativeId,
      ip: req.ip,
    });
    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (error) {
    logger.error('Create feed return failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const listReturnableFeedSales = async (req, res) => {
  try {
    const query = {};
    const farmerId = optionalObjectId(req.query.farmerId, 'farmerId');
    const originalTransactionId = optionalObjectId(
      req.query.originalTransactionId,
      'originalTransactionId'
    );
    if (farmerId) query.farmerId = farmerId;
    if (originalTransactionId) query.originalTransactionId = originalTransactionId;
    query.limit = parseLimit(req.query.limit, 100, 500);

    const sales = await feedReturnService.listReturnableFeedSales(
      req.user.cooperativeId,
      query
    );
    return res.status(200).json({ success: true, sales, count: sales.length });
  } catch (error) {
    logger.error('List returnable feed sales failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const listFeedReturns = async (req, res) => {
  try {
    const query = {};
    const farmerId = optionalObjectId(req.query.farmerId, 'farmerId');
    const originalTransactionId = optionalObjectId(
      req.query.originalTransactionId,
      'originalTransactionId'
    );
    if (farmerId) query.farmerId = farmerId;
    if (originalTransactionId) query.originalTransactionId = originalTransactionId;
    if (req.query.originalLineId) {
      query.originalLineId = String(req.query.originalLineId).slice(0, 128);
    }
    query.limit = parseLimit(req.query.limit, 100, 500);

    const returns = await feedReturnService.listFeedReturns(req.user.cooperativeId, query);
    return res.status(200).json({ success: true, returns, count: returns.length });
  } catch (error) {
    logger.error('List feed returns failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

module.exports = {
  listAllocations,
  getAllocationBreakdown,
  createFeedReturn,
  listFeedReturns,
  listReturnableFeedSales,
};
