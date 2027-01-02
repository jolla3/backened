const settlementService = require('../services/settlementService');
const liabilityAdjustmentService = require('../services/liabilityAdjustmentService');
const logger = require('../utils/logger');
const { serializeErrorForLog } = require('../utils/logRedaction');

const settlementCorrelationOptions = (req) => ({
  correlationId: req.correlationId || req.get?.('x-correlation-id') || null,
});

const logSettlementFailure = (message, req, error, extra = {}) => {
  logger.error(message, {
    correlationId: req.correlationId || null,
    method: req.method,
    path: req.originalUrl || req.url,
    cooperativeId: req.user?.cooperativeId ? String(req.user.cooperativeId) : null,
    userId: req.user?.id ? String(req.user.id) : null,
    batchId: req.params?.batchId != null ? String(req.params.batchId) : null,
    settlementId: req.params?.settlementId != null ? String(req.params.settlementId) : null,
    paymentId: req.params?.paymentId != null ? String(req.params.paymentId) : null,
    adjustmentId: req.params?.adjustmentId != null ? String(req.params.adjustmentId) : null,
    ...extra,
    error: serializeErrorForLog(error),
  });
};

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

    const result = await settlementService.generateSettlements(cooperativeId, y, m, userId, req.ip, settlementCorrelationOptions(req));
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logSettlementFailure('Generate settlements failed', req, error);
    const status = statusFor(error, 400);
    return res.status(status).json({ error: error.message || 'Generation failed' });
  }
};

const approveBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.approveBatch(batchId, userId, cooperativeId, req.ip, settlementCorrelationOptions(req));
    if (!result) throw new Error('No result returned from service');
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logSettlementFailure('Approve batch failed', req, error);
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const settleBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.settleBatch(batchId, userId, cooperativeId, req.ip, settlementCorrelationOptions(req));
    if (!result) throw new Error('No result returned from service');
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logSettlementFailure('Settle batch failed', req, error);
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
    logSettlementFailure('Request settlement override failed', req, error);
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
    logSettlementFailure('Approve settlement override failed', req, error);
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
    logSettlementFailure('Reject settlement override failed', req, error);
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

// Permanently locks a fully-settled period.
const closeBatch = async (req, res) => {
  try {
    const { batchId } = req.params;
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const result = await settlementService.closeBatch(batchId, userId, cooperativeId, req.ip, settlementCorrelationOptions(req));
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logSettlementFailure('Close batch failed', req, error);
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
    logSettlementFailure('Get batch failed', req, error);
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
    logSettlementFailure('Get batch settlements failed', req, error);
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
    logSettlementFailure('Get pending overrides failed', req, error);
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
    logSettlementFailure('Record payment failed', req, error);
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
    logSettlementFailure('Confirm payment failed', req, error);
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
    logSettlementFailure('Get farmer settlements failed', req, error);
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
    logSettlementFailure('Get batches failed', req, error);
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
    logSettlementFailure('Cancel payment failed', req, error);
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
    logSettlementFailure('Fail payment failed', req, error);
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
    logSettlementFailure('Reverse payment failed', req, error);
    return res.status(statusFor(error)).json({ error: error.message });
  }
};

const getPayment = async (req, res) => {
  try {
    const payment = await settlementService.getPayment(req.params.paymentId, req.user.cooperativeId);
    return res.status(200).json({ success: true, payment });
  } catch (error) {
    logSettlementFailure('Get payment failed', req, error);
    return res.status(statusFor(error, 404)).json({ error: error.message });
  }
};

const listPayments = async (req, res) => {
  try {
    const result = await settlementService.listPayments(req.user.cooperativeId, req.query);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    logSettlementFailure('List payments failed', req, error);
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
    logSettlementFailure('Request liability adjustment failed', req, error);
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
    logSettlementFailure('Approve liability adjustment failed', req, error);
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
    logSettlementFailure('Reject liability adjustment failed', req, error);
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
    logSettlementFailure('List liability adjustments failed', req, error);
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