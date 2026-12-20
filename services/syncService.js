const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Inventory = require('../models/inventory');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { getActiveRateVersion } = require('../services/transactionService');
const { isValidDateString } = require('../utils/dateUtils');
const logger = require('../utils/logger');
const { assertNotPurgedIdempotencyKey } = require('../utils/purgedTransactionGuard');

const ALLOWED_TYPES = ['milk', 'feed'];

const toBool = (value) => value === true || value === 'true';

const deriveIdempotencyKey = (delta, cooperativeId, deviceUuid) => {
  if (delta.idempotency_key) return String(delta.idempotency_key);
  const deviceId = delta.device_id || deviceUuid;
  if (deviceId && delta.device_seq_num != null) {
    return `sync:${cooperativeId}:${deviceId}:${delta.device_seq_num}`;
  }
  return null;
};

/**
 * Reconcile a batch of offline deltas (milk/feed transactions) with full
 * financial logic. All writes use the caller-supplied session so a batch is
 * atomic. Validation conflicts are reported per delta and skipped; unexpected
 * errors abort the batch.
 *
 * @param {Array} batch raw client deltas
 * @param {ObjectId|string} cooperativeId authenticated tenant
 * @param {ClientSession} session active Mongo session
 * @param {{actorId?: string, device?: Object}} context authenticated context
 */
const reconcileDeltas = async (batch, cooperativeId, session, context = {}) => {
  const cooperative = await Cooperative.findById(cooperativeId).session(session);
  if (!cooperative) {
    throw new Error('Cooperative not found');
  }

  const actorId = context.actorId || null;
  const deviceUuid = context.device?.uuid || null;

  if (!Array.isArray(batch) || batch.length === 0) {
    throw new Error('batch must be a non-empty array');
  }

  const results = [];
  const conflicts = [];

  for (const delta of batch) {
    // ── 1. Canonical envelope ──────────────────────────────
    const idempotencyKey = deriveIdempotencyKey(delta, cooperative._id, deviceUuid);
    if (!idempotencyKey) {
      conflicts.push({ idempotency_key: null, reason: 'missing_idempotency_key' });
      continue;
    }

    const type = delta.type || 'milk';
    if (!ALLOWED_TYPES.includes(type)) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'unsupported_type' });
      continue;
    }

    const deltaDevice = delta.device_id || deviceUuid;
    if (deviceUuid && deltaDevice && String(deltaDevice) !== String(deviceUuid)) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'device_mismatch' });
      continue;
    }

    if (
      delta.cooperativeId &&
      delta.cooperativeId.toString() !== cooperative._id.toString()
    ) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'cooperative_mismatch' });
      continue;
    }

    // ── 2. Reject replay of a developer-purged request, then check duplicates.
    try {
      await assertNotPurgedIdempotencyKey(cooperative._id, idempotencyKey, session, {
        deviceId: deltaDevice, deviceSeqNum: delta.device_seq_num,
      });
    } catch (error) {
      if (error.code !== 'PURGED_TRANSACTION_REPLAY') throw error;
      conflicts.push({ idempotency_key: idempotencyKey, reason: error.code });
      continue;
    }
    const existing = await Transaction.findOne({
      idempotency_key: idempotencyKey,
      cooperativeId: cooperative._id,
    }).session(session);

    if (existing) {
      results.push({
        idempotency_key: idempotencyKey,
        status: 'duplicate',
        data: existing,
      });
      continue;
    }

    // ── 3. Basic validation ──────────────────────────────
    if ((delta.litres != null && Number(delta.litres) < 0) || (delta.quantity != null && Number(delta.quantity) < 0)) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'negative_value' });
      continue;
    }

    // ── 4. Determine collection date ──────────────────────
    let collectionDate = delta.collectionDate;
    if (!collectionDate) {
      if (delta.timestamp_local) {
        const d = new Date(delta.timestamp_local);
        collectionDate = Number.isNaN(d.getTime())
          ? null
          : d.toISOString().split('T')[0];
      } else {
        collectionDate = new Date().toISOString().split('T')[0];
      }
    }

    if (!collectionDate || !isValidDateString(collectionDate)) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_collection_date' });
      continue;
    }

    // ── 5. Resolve authoritative rate ─────────────────────
    let rateInfo;
    try {
      rateInfo = await getActiveRateVersion(cooperative._id, type, collectionDate);
    } catch (err) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: `rate_error: ${err.message}` });
      continue;
    }

    if (!rateInfo || !rateInfo.rate) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'no_rate_found' });
      continue;
    }

    // ── 6. Validate all referenced entities BEFORE writing ─
    let farmerDoc = null;
    if (delta.farmer_id) {
      farmerDoc = await Farmer.findOne({
        _id: delta.farmer_id,
        cooperativeId: cooperative._id,
      }).session(session);
      if (!farmerDoc) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'farmer_not_found' });
        continue;
      }
    }

    if (type === 'milk' && !farmerDoc) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'farmer_required' });
      continue;
    }

    if (delta.porter_id) {
      const porter = await Porter.findOne({
        _id: delta.porter_id,
        cooperativeId: cooperative._id,
      }).select('_id').session(session);
      if (!porter) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'porter_not_found' });
        continue;
      }
    }

    let productDoc = null;
    let quantity = 0;
    let unitPrice = 0;
    if (type === 'feed') {
      if (!delta.product_id) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'product_required' });
        continue;
      }
      quantity = Number(delta.quantity) || 0;
      if (quantity <= 0) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_quantity' });
        continue;
      }
      productDoc = await Inventory.findOne({
        _id: delta.product_id,
        cooperativeId: cooperative._id,
        deleted: { $ne: true },
      }).session(session);
      if (!productDoc) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'product_not_found' });
        continue;
      }
      unitPrice = Number(productDoc.sellingPrice ?? productDoc.price ?? productDoc.unitPrice);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_product_price' });
        continue;
      }
      if (productDoc.stock < quantity) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'insufficient_stock' });
        continue;
      }
    }

    // ── 7. Authoritative amounts (server-computed) ─────────
    let amount = 0;
    let litres = 0;
    if (type === 'milk') {
      litres = Number(delta.litres) || 0;
      if (litres <= 0) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_litres' });
        continue;
      }
      amount = parseFloat((litres * rateInfo.rate).toFixed(2));
    } else {
      amount = parseFloat((quantity * unitPrice).toFixed(2));
    }

    const paymentMethod = delta.paymentMethod === 'cash' ? 'cash' : 'balance';
    const balanceAdjusted = type === 'feed' && paymentMethod === 'balance' && !!farmerDoc;

    // ── 8. Create the business record ─────────────────────
    const transactionData = {
      receipt_num:
        delta.receipt_num ||
        `SYNC-${String(cooperative._id).slice(-6)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      status: 'completed',
      server_seq_num: delta.server_seq_num || `SYNC-${cooperative._id}-${Date.now()}`,
      timestamp_local: new Date(delta.timestamp_local || collectionDate),
      timestamp_server: new Date(),
      type,
      litres,
      quantity,
      payout: type === 'milk' ? amount : 0,
      cost: type === 'feed' ? amount : 0,
      farmer_id: farmerDoc ? farmerDoc._id : null,
      porter_id: delta.porter_id || null,
      product_id: type === 'feed' ? productDoc._id : null,
      category: type === 'feed' ? (delta.category || productDoc.category) : undefined,
      paymentMethod,
      balanceAdjusted,
      rate_version_id: rateInfo.rate_version_id,
      cooperativeId: cooperative._id,
      zoneId: delta.zoneId || null,
      zone: delta.zone || '',
      collectionDate,
      collectionShift: delta.collectionShift === 'PM' ? 'PM' : 'AM',
      createdBy: actorId,
      entryMethod: 'pos',
      idempotency_key: idempotencyKey,
      device_id: deltaDevice || null,
      device_seq_num: delta.device_seq_num || 0,
      qr_hash: delta.qr_hash || null,
      digital_signature: delta.digital_signature || null,
    };

    const [tx] = await Transaction.create([transactionData], { session });

    // ── 9. Farmer ledger movement ─────────────────────────
    if (farmerDoc && (type === 'milk' || (type === 'feed' && paymentMethod === 'balance'))) {
      const previousBalance = farmerDoc.currentBalance || 0;
      const signedAmount = type === 'milk' ? amount : -amount;
      const newBalance = parseFloat((previousBalance + signedAmount).toFixed(2));

      if (type === 'feed' && !toBool(cooperative.allowNegativeBalances) && newBalance < 0) {
        throw new Error(`insufficient_balance:${idempotencyKey}`);
      }

      const [ledgerEntry] = await Ledger.create([{
        cooperativeId: cooperative._id,
        farmerId: farmerDoc._id,
        transactionId: tx._id,
        type: type === 'milk' ? 'MILK_CREDIT' : 'FEED_DEBIT',
        amount: signedAmount,
        runningBalance: newBalance,
        description:
          type === 'milk'
            ? `Milk delivery ${tx.receipt_num} (sync)`
            : `Feed purchase ${tx.receipt_num} (sync)`,
        reference: tx.receipt_num,
        createdBy: actorId,
        metadata: {
          litres: type === 'milk' ? litres : undefined,
          quantity: type === 'feed' ? quantity : undefined,
          rate: rateInfo.rate,
          rate_version_id: rateInfo.rate_version_id,
          porter_id: delta.porter_id || null,
          collectionShift: transactionData.collectionShift,
          collectionDate,
        },
        timestamp: new Date(),
      }], { session });

      await updateFarmerBalance(farmerDoc._id, newBalance, ledgerEntry._id, session);
      await Transaction.updateOne(
        { _id: tx._id },
        { $set: { wallet_balance_before: previousBalance, wallet_balance_after: newBalance } },
        { session }
      );

      if (type === 'milk' && delta.porter_id) {
        await Porter.updateOne(
          { _id: delta.porter_id, cooperativeId: cooperative._id },
          {
            $inc: {
              'totals.litresCollected': litres,
              'totals.transactionsCount': 1,
            },
          },
          { session }
        );
      }
    }

    // ── 10. Feed stock movement (guarded, cooperative-scoped) ──
    if (type === 'feed') {
      const updated = await Inventory.findOneAndUpdate(
        {
          _id: productDoc._id,
          cooperativeId: cooperative._id,
          stock: { $gte: quantity },
          deleted: { $ne: true },
        },
        { $inc: { stock: -quantity } },
        { new: true, session }
      );
      if (!updated) {
        // Abort the whole batch rather than committing a transaction whose
        // stock movement failed.
        throw new Error(`insufficient_stock_or_invalid_product:${idempotencyKey}`);
      }
    }

    results.push({
      idempotency_key: idempotencyKey,
      status: 'success',
      data: tx,
    });
  }

  logger.info('Reconciliation completed', {
    success: results.length,
    conflicts: conflicts.length,
    cooperativeId: cooperative._id,
  });

  return { results, conflicts };
};

module.exports = { reconcileDeltas };
