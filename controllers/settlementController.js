const settlementService = require('../services/settlementService');
const liabilityAdjustmentService = require('../services/liabilityAdjustmentService');
const logger = require('../utils/logger');

const generateMonthlySettlements = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const { year, month } = req.query;
    const now = new Date();
    // Accounting boundaries are UTC — default off getUTCFullYear/getUTCMonth,
    // not local-timezone getFullYear/getMonth, or the "current period" can
    // silently shift by a day depending on the server/user's timezone.
    const y = parseInt(year, 10) || now.getUTCFullYear();
    const m = parseInt(month, 10) || (now.getUTCMonth() + 1);

    const result = await settlementService.generateSettlements(cooperativeId, y, m, userId, req.ip);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Generate settlements failed', { error: error.message, stack: error.stack });
    const status = statusFor(error, 400);
    return res.status(status).json({ error: error.message || 'Generation failed' });
  }
};

const approveBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.approveBatch(batchId, userId, cooperativeId, req.ip);
    if (!result) throw new Error('No result returned from service');
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Approve batch failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const settleBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.settleBatch(batchId, userId, cooperativeId, req.ip);
    if (!result) throw new Error('No result returned from service');
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Settle batch failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

// Step 1 of the override flow: flag intent to reconcile a MISMATCH, with a reason.
const requestSettlementOverride = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { reason } = req.body;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.requestSettlementOverride(
      settlementId, userId, reason, cooperativeId, req.ip
    );
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Request settlement override failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

// Step 2a: a different, authorized user approves — and must explicitly pick
// one of ACCEPT_ACTUAL / KEEP_ORIGINAL / MANUAL_AMOUNT. This is the only
// place money actually moves for a mismatched settlement.
const approveSettlementOverride = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { resolutionType, manualAmount, notes } = req.body;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.approveSettlementOverride(
      settlementId, userId, resolutionType, manualAmount, notes, cooperativeId, req.ip
    );
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Approve settlement override failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const rejectSettlementOverride = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { notes } = req.body;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.rejectSettlementOverride(
      settlementId, userId, notes, cooperativeId, req.ip
    );
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Reject settlement override failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

// Permanently locks a fully-settled period.
const closeBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.closeBatch(batchId, userId, cooperativeId, req.ip);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Close batch failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const getBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const batch = await settlementService.getBatch(batchId, cooperativeId);
    if (!batch) throw new Error('Batch not found');
    return res.status(200).json({ success: true, batch });
  } catch (error) {
    logger.error('Get batch failed', { error: error.message });
    return res.status(statusFor(error, 404)).json({ error: error.message });
  }
};

const getBatchSettlements = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const { page, limit, farmerId, status } = req.query;
    const result = await settlementService.getBatchSettlements(batchId, cooperativeId, { page, limit, farmerId, status });
    if (!result) throw new Error('No result returned from service');
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Get batch settlements failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

// Queue of settlements currently sitting in MISMATCH / OVERRIDE_REQUESTED for review.
const getPendingOverrides = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const { page, limit } = req.query;
    const result = await settlementService.getPendingOverrides(cooperativeId, { page, limit });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Get pending overrides failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

// Payment lifecycle: pending record -> confirmed cash movement.
const recordPayment = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { amount, method, reference, externalReference, notes } = req.body;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const idempotencyKey =
      req.body?.idempotencyKey ||
      req.get('x-idempotency-key') ||
      req.get('x-request-id');

    const result = await settlementService.recordPayment(
      settlementId,
      { amount, method, reference, externalReference, notes },
      userId,
      cooperativeId,
      req.ip,
      idempotencyKey
    );
    return res.status(201).json(result);
  } catch (error) {
    logger.error('Record payment failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const confirmPayment = async (req, res) => {
  try {
    const { paymentId } = req.params;
    const { externalReference } = req.body;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;

    const result = await settlementService.confirmPayment(
      paymentId,
      userId,
      externalReference,
      cooperativeId,
      req.ip
    );
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Confirm payment failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const getFarmerSettlements = async (req, res) => {
  try {
    const { farmerId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const { limit, status } = req.query;
    const settlements = await settlementService.getFarmerSettlements(
      farmerId, cooperativeId, parseInt(limit) || 12, status
    );
    return res.status(200).json({ success: true, settlements });
  } catch (error) {
    logger.error('Get farmer settlements failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const getBatches = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const { page, limit, status } = req.query;
    const result = await settlementService.getBatches(cooperativeId, { page, limit, status });
    if (!result) throw new Error('No result returned from service');
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('Get batches failed', { error: error.message });
    return res.status(statusFor(error, 500)).json({ error: error.message });
  }
};


const statusFor = (error, fallback = 400) => error.statusCode || (error.code === 'PERIOD_LOCKED' ? 409 : fallback);

const cancelPayment = async (req, res) => {
  try {
    const result = await settlementService.cancelPayment(
      req.params.paymentId,
      req.user.id,
      req.user.cooperativeId,
      req.body?.reason || '',
      req.ip
    );
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Cancel payment failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const failPayment = async (req, res) => {
  try {
    const result = await settlementService.failPayment(
      req.params.paymentId,
      req.user.id,
      req.user.cooperativeId,
      req.body?.reason || '',
      req.ip
    );
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Fail payment failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const reversePayment = async (req, res) => {
  try {
    const result = await settlementService.reversePayment(
      req.params.paymentId,
      req.user.id,
      req.user.cooperativeId,
      req.body?.reason || '',
      req.body?.reversalReference || req.body?.reference || '',
      req.ip
    );
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Reverse payment failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const getPayment = async (req, res) => {
  try {
    const payment = await settlementService.getPayment(req.params.paymentId, req.user.cooperativeId);
    return res.status(200).json({ success: true, payment });
  } catch (error) {
    logger.error('Get payment failed', { error: error.message });
    return res.status(statusFor(error, 404)).json({ error: error.message });
  }
};

const listPayments = async (req, res) => {
  try {
    const result = await settlementService.listPayments(req.user.cooperativeId, req.query);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logger.error('List payments failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const requestLiabilityAdjustment = async (req, res) => {
  try {
    const { settlementId } = req.params;
    const { kind, amount, reason, notes, idempotencyKey } = req.body || {};
    const result = await liabilityAdjustmentService.requestLiabilityAdjustment({
      settlementId,
      kind,
      amount,
      reason: reason || notes,
      requestedBy: req.user.id,
      cooperativeId: req.user.cooperativeId,
      idempotencyKey: idempotencyKey || req.get('x-idempotency-key') || req.get('x-request-id'),
      ip: req.ip,
    });
    return res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (error) {
    logger.error('Request liability adjustment failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const approveLiabilityAdjustment = async (req, res) => {
  try {
    const result = await liabilityAdjustmentService.approveLiabilityAdjustment({
      adjustmentId: req.params.adjustmentId,
      approverId: req.user.id,
      cooperativeId: req.user.cooperativeId,
      notes: req.body?.notes || '',
      ip: req.ip,
    });
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Approve liability adjustment failed', { error: error.message });
    return res.status(statusFor(error, 409)).json({ error: error.message });
  }
};

const rejectLiabilityAdjustment = async (req, res) => {
  try {
    const result = await liabilityAdjustmentService.rejectLiabilityAdjustment({
      adjustmentId: req.params.adjustmentId,
      approverId: req.user.id,
      cooperativeId: req.user.cooperativeId,
      reason: req.body?.reason || req.body?.notes || '',
      ip: req.ip,
    });
    return res.status(200).json(result);
  } catch (error) {
    logger.error('Reject liability adjustment failed', { error: error.message });
    return res.status(statusFor(error, 409)).json({ error: error.message });
  }
};

const listLiabilityAdjustments = async (req, res) => {
  try {
    const adjustments = await liabilityAdjustmentService.listLiabilityAdjustments(
      req.user.cooperativeId,
      req.query
    );
    return res.status(200).json({ success: true, adjustments });
  } catch (error) {
    logger.error('List liability adjustments failed', { error: error.message });
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

module.exports = {
  generateMonthlySettlements,
  approveBatch,
  settleBatch,
  requestSettlementOverride,
  approveSettlementOverride,
  rejectSettlementOverride,
  closeBatch,
  getBatch,
  getBatches,
  getBatchSettlements,
  getPendingOverrides,
  getFarmerSettlements,
  recordPayment,
  confirmPayment,
  cancelPayment,
  failPayment,
  reversePayment,
  getPayment,
  listPayments,
  requestLiabilityAdjustment,
  approveLiabilityAdjustment,
  rejectLiabilityAdjustment,
  listLiabilityAdjustments,
};