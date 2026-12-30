const mongoose = require('mongoose');
const Farmer = require('../models/farmer');
const Inventory = require('../models/inventory');
const Cooperative = require('../models/cooperative');
const { queueSMS } = require('../services/smsService');
const { formatDeductionReceipt } = require('../utils/receiptFormatter');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator');
const { postWalletMovements, runWalletTransaction } = require('../utils/walletLedger');
const logger = require('../utils/logger');

const ALLOWED_REASONS = {
  // `feeds` is intentionally not accepted here: inventory feed handouts must
  // use the feed purchase workflow so stock, receipt, wallet and feed period
  // attribution stay linked. Ledger-only corrections use explicit non-feed
  // adjustment reasons.
  loan: 'LOAN',
  interest: 'INTEREST',
  penalty: 'PENALTY',
  debt: 'MANUAL_ADJUSTMENT',
  other: 'MANUAL_ADJUSTMENT',
};

/**
 * Manual farmer balance deduction.
 *
 * Supports multiple products for feed deductions.
 * Inventory is READ-ONLY: product price is used for calculation.
 * No stock is deducted – this is purely a financial transaction.
 */
async function createManualDeduction({
  farmerId,
  reason,
  amount,
  items,
  description = '',
  cooperativeId,
  adminId,
}) {
  if (!farmerId || !reason || !cooperativeId || !adminId) {
    throw new Error('farmerId, reason, cooperativeId and adminId are required');
  }

  const normalizedReason = String(reason).toLowerCase().trim();
  if (normalizedReason === 'feeds') {
    const err = new Error(
      'Manual feed deductions are disabled. Record inventory feed handouts through the feed purchase workflow.'
    );
    err.code = 'MANUAL_FEED_DEDUCTION_DISABLED';
    err.statusCode = 400;
    throw err;
  }
  const ledgerType = ALLOWED_REASONS[normalizedReason];
  if (!ledgerType) {
    throw new Error(
      `Invalid reason. Allowed values: ${Object.keys(ALLOWED_REASONS).join(', ')}`
    );
  }

  return await runWalletTransaction(async (session) => {
    // ─── Cooperative ──────────────────────────────────────
    const cooperative = await Cooperative.findById(cooperativeId)
      .select('name allowNegativeBalances')
      .session(session);
    if (!cooperative) throw new Error('Cooperative not found');
    const allowNeg = cooperative.allowNegativeBalances === true;

    // ─── Farmer ───────────────────────────────────────────
    const farmer = await Farmer.findOne({
      _id: farmerId,
      cooperativeId,
      isActive: true,
    }).session(session);
    if (!farmer) {
      throw new Error('Farmer not found, inactive, or does not belong to this cooperative');
    }

    // ─── Amount calculation ───────────────────────────────
    let deductionAmount = 0;
    let productSnapshots = [];
    let metadata = { reason: normalizedReason, description: description || undefined };

    if (normalizedReason === 'feeds') {
      // ─── Validate items ──────────────────────────────────
      if (!items || !Array.isArray(items) || items.length === 0) {
        throw new Error('For feed deductions, provide an `items` array with productId and quantity');
      }

      for (const [idx, item] of items.entries()) {
        if (!item || typeof item !== 'object') {
          throw new Error(`Item at index ${idx} must be an object`);
        }
        if (!item.productId) {
          throw new Error(`Item at index ${idx} is missing productId`);
        }
        if (item.quantity == null || item.quantity === '') {
          throw new Error(`Item at index ${idx} is missing quantity`);
        }
      }

      const productIds = items.map(item => String(item.productId));
      const dupCheck = new Set(productIds);
      if (dupCheck.size !== productIds.length) {
        throw new Error('Duplicate product IDs are not allowed');
      }

      for (const id of productIds) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          throw new Error(`Invalid product ID: ${id}`);
        }
      }

      // ─── Fetch products (READ ONLY) ──────────────────────
      const products = await Inventory.find({
        _id: { $in: productIds },
        cooperativeId,
        deleted: { $ne: true },
      })
        .select('name price unit')
        .session(session);

      const productMap = new Map(products.map(p => [p._id.toString(), p]));

      for (const item of items) {
        const productId = String(item.productId);
        const product = productMap.get(productId);
        if (!product) {
          throw new Error(`Product ${productId} not found or does not belong to this cooperative`);
        }

        const qty = Number(item.quantity);
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new Error(`Invalid quantity for product ${product.name}`);
        }

        const unitPrice = Number(product.price);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) {
          throw new Error(`Invalid price for product ${product.name}`);
        }

        const itemTotal = qty * unitPrice;
        deductionAmount += itemTotal;

        productSnapshots.push({
          productId: product._id,
          productName: product.name,
          quantity: qty,
          unitPrice,
          unit: product.unit || 'unit',
          itemTotal,
        });
      }

      metadata = {
        reason: 'feeds',
        items: productSnapshots,
        description: description || undefined,
      };
    } else {
      // ─── Non-feed deduction ──────────────────────────────
      if (amount == null) throw new Error('amount is required for non-feed deductions');
      deductionAmount = Number(amount);
      if (!Number.isFinite(deductionAmount) || deductionAmount <= 0) {
        throw new Error('amount must be a positive number');
      }
    }

    // ─── Generate coded receipt number ───────────────────
    const receiptNum = await generateReceiptNum(cooperative.name);

    // ─── Create ONE guarded wallet movement ──────────────
    const posted = await postWalletMovements({
      cooperativeId,
      farmerId: farmer._id,
      session,
      allowNegativeBalance: allowNeg,
      insufficientBalanceMessage: 'Insufficient farmer balance',
      conflictMessage: 'Concurrent modification detected. Please retry the deduction.',
      movements: [{
        type: ledgerType,
        amount: -deductionAmount,
        description: description || `${normalizedReason} deduction`,
        reference: receiptNum,                 // use the coded receipt as reference
        createdBy: adminId,
        metadata: {
          ...metadata,
          receipt_num: receiptNum,
        },
        timestamp: new Date(),
      }],
    });
    const ledgerEntry = posted.entry;
    const previousBalance = posted.previousBalance;
    const newBalance = posted.newBalance;

    return {
      cooperative,
      farmer,
      ledgerEntry,
      previousBalance,
      newBalance,
      deductionAmount,
      receiptNum,
      normalizedReason,
      ledgerType,
      productSnapshots,
    };
  }, { maxAttempts: 3 }).then(async (outcome) => {
    const {
      cooperative,
      farmer,
      ledgerEntry,
      previousBalance,
      newBalance,
      deductionAmount,
      receiptNum,
      normalizedReason,
      ledgerType,
      productSnapshots,
    } = outcome;

    // ─── SMS after commit ────────────────────────────────
    let smsQueued = false;
    try {
      const receipt = formatDeductionReceipt({
        cooperativeName: cooperative.name,
        receiptNumber: receiptNum,
        farmerName: farmer.name,
        farmerCode: farmer.farmer_code || farmer.code || '',
        reason: normalizedReason,
        amount: deductionAmount,
        walletBalance: newBalance,
        items: productSnapshots.length > 0 ? productSnapshots : undefined,
      });

      if (farmer.phone) {
        await queueSMS({
          to: farmer.phone,
          message: receipt.sms,
          type: 'balance_deduction',
          cooperativeId,
          farmerId: farmer._id,
          metadata: {
            ledgerId: ledgerEntry._id,
            receiptNumber: receiptNum,
            reason: normalizedReason,
          },
        });
        smsQueued = true;
      }
    } catch (smsErr) {
      logger.error('SMS queue failed after successful deduction', {
        error: smsErr.message,
        farmerId,
        ledgerId: ledgerEntry._id,
        cooperativeId,
      });
    }

    // ─── Response ────────────────────────────────────────
    return {
      success: true,
      deduction: {
        amount: deductionAmount,
        reason: normalizedReason,
        type: ledgerType,
        reference: receiptNum,
        receiptNumber: receiptNum,
      },
      farmer: {
        id: farmer._id,
        name: farmer.name,
        farmer_code: farmer.farmer_code,
        previousBalance,
        newBalance,
      },
      items: productSnapshots.length > 0 ? productSnapshots : undefined,
      ledgerEntry: {
        id: ledgerEntry._id,
        reference: ledgerEntry.reference,
      },
      smsQueued,
    };
  }).catch((err) => {
    logger.error('Manual deduction failed – rolled back', {
      error: err.message,
      farmerId,
      reason: normalizedReason,
      cooperativeId,
    });
    throw err;
  });
}

module.exports = { createManualDeduction };