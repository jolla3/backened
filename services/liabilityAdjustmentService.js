const mongoose = require('mongoose');
const LiabilityAdjustment = require('../models/liabilityAdjustment');
const Settlement = require('../models/settlement');
const AuditLog = require('../models/auditLog');
const { runWalletTransaction, round2 } = require('../utils/walletLedger');
const { money } = require('./settlementMath');
const logger = require('../utils/logger');

const TX_OPTS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

const makeError = (message, code = 'LIABILITY_ADJUSTMENT_INVALID', statusCode = 400) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const retryableConflict = (message) => {
  const error = new Error(message);
  error.code = 'WRITE_CONFLICT';
  error.statusCode = 409;
  return error;
};

const assertSettlement = (settlement, cooperativeId) => {
  if (!settlement) throw makeError('Settlement not found', 'NOT_FOUND', 404);
  if (String(settlement.cooperativeId) !== String(cooperativeId)) {
    throw makeError('Settlement does not belong to this cooperative', 'TENANT_MISMATCH', 403);
  }
  if (Number(settlement.accountingVersion) !== 2) {
    throw makeError(
      'Settlement is not baselined to v2 accounting; resolve historical migration exceptions before liability adjustments',
      'LEGACY_SETTLEMENT_UNBASELINED',
      409
    );
  }
  if (settlement.status !== 'SETTLED') {
    throw makeError(`Settlement is ${settlement.status}; liability adjustments require a locked SETTLED settlement`, 'SETTLEMENT_NOT_LOCKED', 409);
  }
};

const audit = async (userId, action, metadata, ip, session) => {
  if (!AuditLog || typeof AuditLog.create !== 'function') return;
  try {
    await AuditLog.create([{
      userId,
      action,
      metadata,
      ipAddress: ip,
      timestamp: new Date(),
    }], { session });
  } catch (error) {
    logger.warn('Liability adjustment audit failed', { error: error.message });
    throw error;
  }
};

const requestLiabilityAdjustment = async ({
  settlementId,
  kind,
  amount,
  reason,
  requestedBy,
  cooperativeId,
  idempotencyKey = null,
  ip = null,
}) => {
  if (!['WRITE_OFF', 'REINSTATEMENT'].includes(kind)) {
    throw makeError('kind must be WRITE_OFF or REINSTATEMENT');
  }
  if (!reason || !String(reason).trim()) {
    throw makeError('Adjustment reason is required');
  }
  if (!requestedBy) throw makeError('requestedBy is required');
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw makeError('Adjustment amount must be a positive number');
  }
  const adjustmentAmount = money(numericAmount);
  const normalizedKey =
    typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : null;

  return runWalletTransaction(async (session) => {
    if (normalizedKey) {
      const existing = await LiabilityAdjustment.findOne({
        cooperativeId,
        idempotencyKey: normalizedKey,
      }).session(session);
      if (existing) {
        return {
          success: true,
          adjustment: existing,
          idempotentReplay: true,
        };
      }
    }

    const settlement = await Settlement.findOne({
      _id: settlementId,
      cooperativeId,
    }).session(session);
    assertSettlement(settlement, cooperativeId);

    if (kind === 'WRITE_OFF') {
      const available = round2(
        Number(settlement.settlementAmount || 0) -
          Number(settlement.amountPaid || 0) -
          Number(settlement.pendingReserved || 0) -
          Number(settlement.writtenOffNet || 0)
      );
      if (adjustmentAmount > available + 0.0001) {
        throw makeError(
          `Write-off exceeds unreserved unpaid liability (${available} available)`,
          'WRITE_OFF_CAPACITY_EXCEEDED',
          409
        );
      }
    } else {
      const discharge = round2(Number(settlement.writtenOffNet || 0));
      if (adjustmentAmount > discharge + 0.0001) {
        throw makeError(
          `Reinstatement exceeds prior net written-off discharge (${discharge} available)`,
          'REINSTATEMENT_CAP_EXCEEDED',
          409
        );
      }
    }

    let adjustment;
    try {
      [adjustment] = await LiabilityAdjustment.create([{
        cooperativeId,
        settlementId: settlement._id,
        farmerId: settlement.farmerId,
        batchId: settlement.batchId,
        kind,
        amount: adjustmentAmount,
        reason: String(reason).trim(),
        status: 'PENDING',
        requestedBy,
        requestedAt: new Date(),
        idempotencyKey: normalizedKey || undefined,
      }], { session });
    } catch (error) {
      if (error && error.code === 11000) {
        throw retryableConflict('Liability adjustment idempotency conflict; retry.');
      }
      throw error;
    }

    await audit(
      requestedBy,
      kind === 'WRITE_OFF'
        ? 'LIABILITY_WRITE_OFF_REQUESTED'
        : 'LIABILITY_REINSTATEMENT_REQUESTED',
      {
        adjustmentId: adjustment._id,
        settlementId: settlement._id,
        cooperativeId: settlement.cooperativeId,
        kind,
        amount: adjustmentAmount,
        reason: String(reason).trim(),
      },
      ip,
      session
    );

    return { success: true, adjustment };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

const approveLiabilityAdjustment = async ({
  adjustmentId,
  approverId,
  cooperativeId,
  notes = '',
  ip = null,
}) => {
  if (!approverId) throw makeError('approverId is required');

  return runWalletTransaction(async (session) => {
    const adjustment = await LiabilityAdjustment.findOne({
      _id: adjustmentId,
      cooperativeId,
    }).session(session);
    if (!adjustment) throw makeError('Liability adjustment not found', 'NOT_FOUND', 404);
    if (adjustment.status === 'APPROVED') {
      const settlement = await Settlement.findOne({
        _id: adjustment.settlementId,
        cooperativeId,
      }).session(session);
      return {
        success: true,
        adjustment,
        settlement,
        idempotentReplay: true,
      };
    }
    if (adjustment.status !== 'PENDING') {
      throw makeError(
        `Liability adjustment is ${adjustment.status} and cannot be approved`,
        'LIABILITY_ADJUSTMENT_CONFLICT',
        409
      );
    }
    if (String(adjustment.requestedBy) === String(approverId)) {
      throw makeError(
        'Approver must be a different user from the adjustment requester',
        'DUAL_CONTROL_REQUIRED',
        409
      );
    }

    const settlement = await Settlement.findOne({
      _id: adjustment.settlementId,
      cooperativeId,
    }).session(session);
    assertSettlement(settlement, cooperativeId);

    const amount = money(adjustment.amount);
    const approvedAt = new Date();
    const approved = await LiabilityAdjustment.findOneAndUpdate(
      {
        _id: adjustment._id,
        cooperativeId,
        status: 'PENDING',
      },
      {
        $set: {
          status: 'APPROVED',
          approvedBy: approverId,
          approvedAt,
          appliedAt: approvedAt,
          approvalNotes: notes ? String(notes).trim() : '',
        },
      },
      { returnDocument: 'after', session }
    );
    if (!approved) {
      throw retryableConflict('Liability adjustment changed concurrently; retry approval.');
    }

    let updatedSettlement;
    if (adjustment.kind === 'WRITE_OFF') {
      updatedSettlement = await Settlement.findOneAndUpdate(
        {
          _id: settlement._id,
          cooperativeId,
          status: 'SETTLED',
          accountingVersion: 2,
          $expr: {
            $lte: [
              {
                $add: [
                  { $ifNull: ['$amountPaid', 0] },
                  { $ifNull: ['$pendingReserved', 0] },
                  { $ifNull: ['$writtenOffNet', 0] },
                  amount,
                ],
              },
              { $ifNull: ['$settlementAmount', 0] },
            ],
          },
        },
        { $inc: { writtenOffNet: amount } },
        { returnDocument: 'after', session }
      );
      if (!updatedSettlement) {
        throw makeError(
          'Write-off exceeds unreserved unpaid liability at approval time',
          'WRITE_OFF_CAPACITY_EXCEEDED',
          409
        );
      }
    } else {
      updatedSettlement = await Settlement.findOneAndUpdate(
        {
          _id: settlement._id,
          cooperativeId,
          status: 'SETTLED',
          accountingVersion: 2,
          $expr: {
            $gte: [{ $ifNull: ['$writtenOffNet', 0] }, amount],
          },
        },
        { $inc: { writtenOffNet: -amount } },
        { returnDocument: 'after', session }
      );
      if (!updatedSettlement) {
        throw makeError(
          'Reinstatement exceeds prior net written-off discharge at approval time',
          'REINSTATEMENT_CAP_EXCEEDED',
          409
        );
      }
    }

    await audit(
      approverId,
      adjustment.kind === 'WRITE_OFF'
        ? 'LIABILITY_WRITE_OFF_APPROVED'
        : 'LIABILITY_REINSTATEMENT_APPROVED',
      {
        adjustmentId: approved._id,
        settlementId: settlement._id,
        cooperativeId: settlement.cooperativeId,
        kind: adjustment.kind,
        amount,
        requestedBy: adjustment.requestedBy,
        approvedBy: approverId,
        notes: notes ? String(notes).trim() : '',
      },
      ip,
      session
    );

    return {
      success: true,
      adjustment: approved,
      settlement: updatedSettlement,
      idempotentReplay: false,
    };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

const rejectLiabilityAdjustment = async ({
  adjustmentId,
  approverId,
  cooperativeId,
  reason = '',
  ip = null,
}) => {
  if (!approverId) throw makeError('approverId is required');
  return runWalletTransaction(async (session) => {
    const adjustment = await LiabilityAdjustment.findOne({
      _id: adjustmentId,
      cooperativeId,
    }).session(session);
    if (!adjustment) throw makeError('Liability adjustment not found', 'NOT_FOUND', 404);
    if (adjustment.status === 'REJECTED') {
      return { success: true, adjustment, idempotentReplay: true };
    }
    if (adjustment.status !== 'PENDING') {
      throw makeError(
        `Liability adjustment is ${adjustment.status} and cannot be rejected`,
        'LIABILITY_ADJUSTMENT_CONFLICT',
        409
      );
    }
    const rejected = await LiabilityAdjustment.findOneAndUpdate(
      { _id: adjustment._id, cooperativeId, status: 'PENDING' },
      {
        $set: {
          status: 'REJECTED',
          rejectedBy: approverId,
          rejectedAt: new Date(),
          rejectionReason: reason ? String(reason).trim() : '',
        },
      },
      { returnDocument: 'after', session }
    );
    if (!rejected) {
      throw retryableConflict('Liability adjustment changed concurrently; retry rejection.');
    }
    await audit(
      approverId,
      'LIABILITY_ADJUSTMENT_REJECTED',
      {
        adjustmentId: rejected._id,
        settlementId: rejected.settlementId,
        cooperativeId,
        kind: rejected.kind,
        amount: rejected.amount,
        reason: reason ? String(reason).trim() : '',
      },
      ip,
      session
    );
    return { success: true, adjustment: rejected };
  }, { maxAttempts: 5, txOptions: TX_OPTS });
};

/**
 * Convenience path for callers that supply a distinct pre-authorized approver
 * in one command. Dual control is still enforced; the request + approval run
 * atomically. Without approvedBy it behaves like requestLiabilityAdjustment.
 */
const createLiabilityAdjustment = async (data) => {
  if (!data?.approvedBy) return requestLiabilityAdjustment(data);
  if (String(data.approvedBy) === String(data.requestedBy)) {
    throw makeError('Approver must be a different user from the adjustment requester', 'DUAL_CONTROL_REQUIRED', 409);
  }
  const requested = await requestLiabilityAdjustment(data);
  if (requested.idempotentReplay) {
    if (requested.adjustment.status === 'APPROVED') return requested;
    if (requested.adjustment.status === 'REJECTED') {
      throw makeError('Liability adjustment was rejected', 'LIABILITY_ADJUSTMENT_CONFLICT', 409);
    }
  }
  const approved = await approveLiabilityAdjustment({
    adjustmentId: requested.adjustment._id,
    approverId: data.approvedBy,
    cooperativeId: data.cooperativeId,
    notes: data.notes,
    ip: data.ip,
  });
  return { ...approved, idempotentReplay: requested.idempotentReplay || false };
};

const listLiabilityAdjustments = async (cooperativeId, query = {}) => {
  const filter = { cooperativeId };
  if (query.settlementId) filter.settlementId = query.settlementId;
  if (query.status) filter.status = query.status;
  if (query.kind) filter.kind = query.kind;
  const limit = Math.min(parseInt(query.limit, 10) || 100, 500);
  return LiabilityAdjustment.find(filter)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
};

module.exports = {
  requestLiabilityAdjustment,
  approveLiabilityAdjustment,
  rejectLiabilityAdjustment,
  createLiabilityAdjustment,
  listLiabilityAdjustments,
};
