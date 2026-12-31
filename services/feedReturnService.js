const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const FeedReturn = require('../models/feedReturn');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const Inventory = require('../models/inventory');
const Ledger = require('../models/ledger');
const AuditLog = require('../models/auditLog');
const { postWalletMovements, runWalletTransaction, getWalletBalance, createWalletConflictError } = require('../utils/walletLedger');
const { createReversalCreditAllocation } = require('./feedAccountingService');
const { isDeferredFeedDebt } = require('./feedDebtService');
const { round2, getNairobiYearMonth } = require('./settlementMath');
const { getKenyaDateString } = require('../utils/dateUtils');
const logger = require('../utils/logger');

const TX_OPTS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

const makeError = (message, code = 'FEED_RETURN_INVALID', statusCode = 400) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const assertCoop = (doc, cooperativeId, label) => {
  if (!doc) throw makeError(`${label} not found`, 'NOT_FOUND', 404);
  if (String(doc.cooperativeId) !== String(cooperativeId)) {
    throw makeError(`${label} does not belong to this cooperative`, 'TENANT_MISMATCH', 403);
  }
};

const writeAudit = async (userId, action, metadata, ip, session) => {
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
    logger.warn('Feed return audit log failed', { error: error.message });
    throw error;
  }
};

const validateReturnShape = ({
  originalTransaction,
  quantity,
  restockQuantity,
  writeOffQuantity,
  amount,
  refundMethod,
}) => {
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw makeError('Return quantity must be a positive number');
  }
  if (qty > Number(originalTransaction.quantity || 0) + 1e-9) {
    throw makeError('Return quantity exceeds original sold line quantity');
  }
  const restock = restockQuantity == null ? qty : Number(restockQuantity);
  const writeOff = writeOffQuantity == null ? 0 : Number(writeOffQuantity);
  if (!Number.isFinite(restock) || restock < 0 || !Number.isFinite(writeOff) || writeOff < 0) {
    throw makeError('restockQuantity and writeOffQuantity must be non-negative numbers');
  }
  if (Math.abs(round2(restock + writeOff) - round2(qty)) > 0.0001) {
    throw makeError('restockQuantity + writeOffQuantity must equal return quantity');
  }
  const normalizedOriginalMethod = originalTransaction.paymentMethod === 'cash' ? 'cash' : 'balance';
  const expectedMethod = normalizedOriginalMethod === 'cash' ? 'CASH' : 'WALLET';
  const method = refundMethod ? String(refundMethod).toUpperCase() : expectedMethod;
  if (method !== expectedMethod) {
    throw makeError(
      `Refund method ${method} does not match original payment method ${normalizedOriginalMethod}`
    );
  }
  if (amount != null) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) {
      throw makeError('Return amount must be a positive number');
    }
  }
  return { qty, restock, writeOff, method };
};

const createFeedReturnInSession = async (data, session) => {
  const {
    originalTransactionId,
    originalLineId,
    quantity,
    restockQuantity,
    writeOffQuantity,
    amount: requestedAmount,
    refundMethod,
    reason,
    idempotencyKey,
    createdBy,
    cooperativeId,
    ip = null,
  } = data;

  if (!originalTransactionId || !mongoose.Types.ObjectId.isValid(originalTransactionId)) {
    throw makeError('A valid originalTransactionId is required');
  }
  if (!createdBy) throw makeError('createdBy is required');
  if (!reason || !String(reason).trim()) throw makeError('Return reason is required');

  const normalizedKey =
    typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : null;

  if (normalizedKey) {
    const existing = await FeedReturn.findOne({
      cooperativeId,
      idempotencyKey: normalizedKey,
    }).session(session);
    if (existing) {
      const allocation = existing.recoveryAllocationId
        ? await FeedRecoveryAllocation.findOne({
            _id: existing.recoveryAllocationId,
            cooperativeId,
          }).session(session)
        : null;
      const ledgerEntry = existing.ledgerEntryId
        ? await Ledger.findOne({ _id: existing.ledgerEntryId, cooperativeId }).session(session)
        : null;
      return {
        success: true,
        feedReturn: existing,
        allocation,
        ledgerEntry,
        idempotentReplay: true,
      };
    }
  }

  const originalTransaction = await Transaction.findOne({
    _id: originalTransactionId,
    cooperativeId,
  }).session(session);
  if (!originalTransaction) throw makeError('Original feed transaction not found', 'NOT_FOUND', 404);
  if (originalTransaction.type !== 'feed') {
    throw makeError('Only feed sale lines can be returned');
  }
  if (originalTransaction.status !== 'completed') {
    throw makeError('Only completed feed sale lines can be returned');
  }
  if (!originalTransaction.farmer_id) {
    throw makeError('Original feed transaction has no farmer');
  }
  if (isDeferredFeedDebt(originalTransaction)) {
    throw makeError(
      'Deferred feed debt purchases did not debit the wallet and cannot use the legacy feed return wallet-credit workflow',
      'FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED',
      409
    );
  }
  if (originalLineId != null && String(originalLineId) !== String(originalTransaction._id)) {
    throw makeError('originalLineId must match the immutable original sale line transaction id');
  }

  if (normalizedKey) {
    const concurrentExisting = await FeedReturn.findOne({
      cooperativeId,
      idempotencyKey: normalizedKey,
    }).session(session);
    if (concurrentExisting) {
      return { success: true, feedReturn: concurrentExisting, idempotentReplay: true };
    }
  }

  const shape = validateReturnShape({
    originalTransaction,
    quantity,
    restockQuantity,
    writeOffQuantity,
    amount: requestedAmount,
    refundMethod,
  });

  // Serialize all returns against the same original line, including cash and
  // write-off returns that post no wallet/inventory row. Touching only the
  // revision field leaves the immutable sale facts untouched; concurrent
  // return transactions conflict on this document and retry with fresh state.
  const currentRevision = Number(originalTransaction.returnRevision || 0);
  const revisionFilter = currentRevision === 0
    ? { $or: [{ returnRevision: 0 }, { returnRevision: { $exists: false } }] }
    : { returnRevision: currentRevision };
  const guardedLine = await Transaction.findOneAndUpdate(
    {
      _id: originalTransaction._id,
      cooperativeId,
      $and: [revisionFilter],
    },
    {
      $inc: { returnRevision: 1 },
      $set: { updatedAt: new Date() },
    },
    { returnDocument: 'after', session }
  );
  if (!guardedLine) {
    throw createWalletConflictError(
      `Feed sale line changed concurrently during return: ${originalTransaction._id}`,
      'FEED_RETURN_CONCURRENCY_CONFLICT'
    );
  }

  const previousReturns = await FeedReturn.find({
    cooperativeId,
    originalTransactionId: originalTransaction._id,
  })
    .sort({ createdAt: 1 })
    .session(session);

  let returnedQty = 0;
  let returnedAmount = 0;
  let cashRefunded = 0;
  let walletCredited = 0;
  for (const prev of previousReturns) {
    returnedQty = round2(returnedQty + Number(prev.quantity || 0));
    returnedAmount = round2(returnedAmount + Number(prev.amount || 0));
    cashRefunded = round2(cashRefunded + Number(prev.cashRefundAmount || 0));
    walletCredited = round2(walletCredited + Number(prev.walletCreditAmount || 0));
  }

  const originalQty = Number(originalTransaction.quantity || 0);
  const originalValue = round2(originalTransaction.cost || 0);
  const remainingQty = round2(originalQty - returnedQty);
  const remainingValue = round2(originalValue - returnedAmount);

  if (shape.qty > remainingQty + 0.0001) {
    throw makeError(
      `Return quantity exceeds remaining line quantity (${remainingQty} remaining)`,
      'FEED_RETURN_CAP_EXCEEDED',
      409
    );
  }

  let amount;
  if (requestedAmount != null) {
    amount = round2(requestedAmount);
  } else if (Math.abs(shape.qty - remainingQty) <= 0.0001) {
    amount = remainingValue;
  } else if (originalQty > 0) {
    amount = round2((originalValue * shape.qty) / originalQty);
  } else {
    amount = 0;
  }
  if (!(amount > 0)) {
    throw makeError('Return amount must be positive');
  }
  if (amount > remainingValue + 0.0001) {
    throw makeError(
      `Return value exceeds remaining original line value (${remainingValue} remaining)`,
      'FEED_RETURN_CAP_EXCEEDED',
      409
    );
  }

  const isCash = shape.method === 'CASH';
  const cashRefundAmount = isCash ? amount : 0;
  const walletCreditAmount = isCash ? 0 : amount;

  if (isCash && round2(cashRefunded + cashRefundAmount) > originalValue + 0.0001) {
    throw makeError('Cumulative cash refund exceeds original cash line value', 'FEED_RETURN_CAP_EXCEEDED', 409);
  }
  if (!isCash && round2(walletCredited + walletCreditAmount) > originalValue + 0.0001) {
    throw makeError(
      'Cumulative wallet/recovery credit exceeds original balance line recoverable amount',
      'FEED_RETURN_CAP_EXCEEDED',
      409
    );
  }

  const returnId = new mongoose.Types.ObjectId();
  const originalFeedPeriod = originalTransaction.feedPeriod || null;
  const originalFeedPeriodKey =
    originalTransaction.feedPeriod?.periodKey ||
    originalTransaction.feedPeriod?.periodEnd ||
    null;

  let ledgerEntryId = null;
  let recoveryAllocationId = null;
  let balanceBefore = null;
  let balanceAfter = null;
  let allocation = null;

  if (isCash) {
    const walletSnapshot = await getWalletBalance({
      cooperativeId,
      farmerId: originalTransaction.farmer_id,
      session,
    });
    balanceBefore = walletSnapshot.balance;
    balanceAfter = walletSnapshot.balance;
  } else {
    // Balance-funded original: exactly one wallet credit and one matching
    // REVERSAL_CREDIT allocation. No second ledger row is ever posted.
    const posted = await postWalletMovements({
      cooperativeId,
      farmerId: originalTransaction.farmer_id,
      session,
      allowNegativeBalance: true,
      movements: [{
        transactionId: originalTransaction._id,
        type: 'FEED_REVERSAL_CREDIT',
        amount,
        description: `Feed return - ${originalTransaction.receipt_num}`,
        reference: originalTransaction.receipt_num,
        createdBy,
        idempotencyKey: `FEED_RETURN_WALLET:${cooperativeId}:${returnId}`,
        businessDate: getKenyaDateString(new Date()),
        metadata: {
          feedReturnId: returnId.toString(),
          originalTransactionId: originalTransaction._id.toString(),
          productId: originalTransaction.product_id
            ? originalTransaction.product_id.toString()
            : null,
          quantity: shape.qty,
          originalFeedPeriodKey,
          reason: String(reason).trim(),
        },
        timestamp: new Date(),
      }],
      conflictCode: 'FARMER_BALANCE_CONFLICT',
      conflictMessage: `Farmer balance changed concurrently during feed return: ${originalTransaction.farmer_id}`,
    });
    ledgerEntryId = posted.entry._id;
    balanceBefore = posted.previousBalance;
    balanceAfter = posted.newBalance;

    allocation = await createReversalCreditAllocation({
      feedReturn: {
        _id: returnId,
        cooperativeId,
        farmerId: originalTransaction.farmer_id,
        quantity: shape.qty,
        refundMethod: shape.method,
        originalFeedPeriodKey,
        originalFeedPeriod,
      },
      originalTransaction,
      amount,
      createdBy,
      reason: `Feed return: ${String(reason).trim()}`,
      session,
    });
    recoveryAllocationId = allocation._id;
  }

  // Guarded stock restoration only for restocked quantity; write-off quantity
  // is explicitly recorded as disposed and never increments inventory.
  if (shape.restock > 0) {
    if (!originalTransaction.product_id) {
      throw makeError('Original feed line has no inventory product to restock');
    }
    const restored = await Inventory.findOneAndUpdate(
      {
        _id: originalTransaction.product_id,
        cooperativeId,
        deleted: { $ne: true },
      },
      { $inc: { stock: shape.restock } },
      { returnDocument: 'after', session }
    );
    if (!restored) {
      throw makeError('Inventory product for original feed line not found', 'PRODUCT_NOT_FOUND', 404);
    }
  }

  const [feedReturn] = await FeedReturn.create([{
    _id: returnId,
    cooperativeId,
    farmerId: originalTransaction.farmer_id,
    originalTransactionId: originalTransaction._id,
    originalLineId: String(originalTransaction._id),
    purchaseId: originalTransaction.purchaseId || undefined,
    productId: originalTransaction.product_id || undefined,
    productName: originalTransaction.productName || undefined,
    quantity: shape.qty,
    amount,
    unitPrice: originalQty > 0 ? round2(originalValue / originalQty) : 0,
    restockQuantity: shape.restock,
    writeOffQuantity: shape.writeOff,
    refundMethod: shape.method,
    cashRefundAmount,
    walletCreditAmount,
    originalFeedPeriodKey: originalFeedPeriodKey || undefined,
    originalFeedPeriod: originalFeedPeriod || undefined,
    originalPaymentMethod: originalTransaction.paymentMethod === 'cash' ? 'cash' : 'balance',
    ledgerEntryId: ledgerEntryId || undefined,
    recoveryAllocationId: recoveryAllocationId || undefined,
    reason: String(reason).trim(),
    idempotencyKey: normalizedKey || undefined,
    createdBy,
    status: 'COMPLETED',
  }], { session });

  await writeAudit(
    createdBy,
    isCash ? 'FEED_RETURN_CASH_REFUND' : 'FEED_RETURN_WALLET_CREDIT',
    {
      feedReturnId: feedReturn._id,
      originalTransactionId: originalTransaction._id,
      cooperativeId,
      farmerId: originalTransaction.farmer_id,
      quantity: shape.qty,
      amount,
      restockQuantity: shape.restock,
      writeOffQuantity: shape.writeOff,
      refundMethod: shape.method,
      cashRefundAmount,
      walletCreditAmount,
      ledgerEntryId,
      recoveryAllocationId,
      originalFeedPeriodKey,
    },
    ip,
    session
  );

  return {
    success: true,
    feedReturn,
    allocation,
    ledgerEntry: ledgerEntryId ? { _id: ledgerEntryId } : null,
    balanceBefore,
    balanceAfter,
    idempotentReplay: false,
  };
};

const createFeedReturn = async (data, existingSession = null) => {
  if (existingSession) {
    return createFeedReturnInSession(data, existingSession);
  }
  return runWalletTransaction(
    (session) => createFeedReturnInSession(data, session),
    { maxAttempts: 5, txOptions: TX_OPTS }
  );
};

const listFeedReturns = async (cooperativeId, query = {}) => {
  const filter = { cooperativeId };
  if (query.farmerId) {
    if (!mongoose.Types.ObjectId.isValid(String(query.farmerId))) {
      throw makeError('Invalid farmerId');
    }
    filter.farmerId = String(query.farmerId);
  }
  if (query.originalTransactionId) {
    if (!mongoose.Types.ObjectId.isValid(String(query.originalTransactionId))) {
      throw makeError('Invalid originalTransactionId');
    }
    filter.originalTransactionId = String(query.originalTransactionId);
  }
  if (query.originalLineId) filter.originalLineId = String(query.originalLineId);
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
  return FeedReturn.find(filter)
    .populate('farmerId', 'name farmer_code')
    .populate('originalTransactionId', 'receipt_num productName quantity cost paymentMethod collectionDate feedPeriod')
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
};

/**
 * List completed feed sale lines with cumulative return caps so the UI can
 * select a real original line for a partial return without exposing raw IDs.
 */
const listReturnableFeedSales = async (cooperativeId, query = {}) => {
  const filter = { cooperativeId, type: 'feed', status: 'completed' };
  if (query.farmerId) {
    if (!mongoose.Types.ObjectId.isValid(String(query.farmerId))) {
      throw makeError('Invalid farmerId');
    }
    filter.farmer_id = String(query.farmerId);
  }
  if (query.originalTransactionId) {
    if (!mongoose.Types.ObjectId.isValid(String(query.originalTransactionId))) {
      throw makeError('Invalid originalTransactionId');
    }
    filter._id = String(query.originalTransactionId);
  }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
  const sales = await Transaction.find(filter)
    .populate('farmer_id', 'name farmer_code')
    .sort({ timestamp_server: -1, createdAt: -1 })
    .limit(limit)
    .lean();
  const ids = sales.map((s) => s._id);
  const coopObjectId = mongoose.Types.ObjectId.isValid(cooperativeId)
    ? new mongoose.Types.ObjectId(cooperativeId)
    : cooperativeId;
  const [returnAgg, allocationRows] = ids.length
    ? await Promise.all([
        FeedReturn.aggregate([
          { $match: { cooperativeId: coopObjectId, originalTransactionId: { $in: ids } } },
          { $group: { _id: '$originalTransactionId', returnedQuantity: { $sum: '$quantity' }, returnedAmount: { $sum: '$amount' }, returnCount: { $sum: 1 } } },
        ]),
        FeedRecoveryAllocation.find({
          cooperativeId,
          transactionId: { $in: ids },
        })
          .select('transactionId kind originalFeedPeriodKey intendedYear intendedMonth year month amount delta status')
          .lean(),
      ])
    : [[], []];
  const byTx = new Map(returnAgg.map((r) => [String(r._id), r]));
  const allocationsByTx = new Map();
  for (const alloc of allocationRows) {
    const key = String(alloc.transactionId);
    const list = allocationsByTx.get(key) || [];
    list.push({
      _id: alloc._id,
      kind: alloc.kind,
      originalFeedPeriodKey: alloc.originalFeedPeriodKey || null,
      intendedYear: alloc.intendedYear ?? null,
      intendedMonth: alloc.intendedMonth ?? null,
      year: alloc.year,
      month: alloc.month,
      amount: alloc.amount,
      delta: alloc.delta,
      status: alloc.status,
      createsWalletMovement: false,
    });
    allocationsByTx.set(key, list);
  }
  return sales.map((s) => {
    const agg = byTx.get(String(s._id));
    const quantity = Number(s.quantity || 0);
    const cost = round2(s.cost || 0);
    const returnedQuantity = round2(agg?.returnedQuantity || 0);
    const returnedAmount = round2(agg?.returnedAmount || 0);
    const remainingQuantity = round2(quantity - returnedQuantity);
    const remainingValue = round2(cost - returnedAmount);
    return {
      _id: s._id,
      receiptNumber: s.receipt_num,
      farmerId: s.farmer_id?._id || s.farmer_id || null,
      farmerName: s.farmer_id?.name || '',
      farmerCode: s.farmer_id?.farmer_code || '',
      productName: s.productName || '',
      quantity,
      cost,
      paymentMethod: s.paymentMethod === 'cash' ? 'cash' : 'balance',
      collectionDate: s.collectionDate,
      feedPeriod: s.feedPeriod || null,
      returnedQuantity,
      returnedAmount,
      remainingQuantity,
      remainingValue,
      returnCount: agg?.returnCount || 0,
      recoveryAllocations: allocationsByTx.get(String(s._id)) || [],
      feedAccountingModel: s.feedAccountingModel || null,
      returnable:
        remainingQuantity > 0.0001 &&
        remainingValue > 0.0001 &&
        !isDeferredFeedDebt(s),
      returnUnsupportedReason: isDeferredFeedDebt(s)
        ? 'FEED_RETURN_DEFERRED_DEBT_UNSUPPORTED'
        : null,
    };
  });
};

module.exports = {
  createFeedReturn,
  listFeedReturns,
  listReturnableFeedSales,
};
