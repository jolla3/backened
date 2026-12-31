const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Inventory = require('../models/inventory');
const Cooperative = require('../models/cooperative');
const { postWalletMovements, getWalletBalance } = require('../utils/walletLedger');
const { getActiveRateVersion } = require('../services/transactionService');
const {
  isValidDateString,
  getKenyaDateString,
  getKenyaShift,
  parseKenyaDate,
} = require('../utils/dateUtils');
const logger = require('../utils/logger');
const { getFeedPeriodForDate } = require('../utils/feedPeriodUtils');
const { createOriginalAllocationForTransaction } = require('./feedAccountingService');
const {
  FEED_ACCOUNTING_MODELS,
  formatSettlementPeriodLabel,
} = require('./feedDebtService');
const { assertNotPurgedIdempotencyKey } = require('../utils/purgedTransactionGuard');
const { buildMilkReceiptSnapshot, deriveCanonicalMilkData } = require('./milkReceiptContract');
const { formatFeedReceipt } = require('../utils/receiptFormatter');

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
      let canonicalData = existing;
      if ((existing.type || type) === 'milk') {
        const existingObj =
          typeof existing.toObject === 'function' ? existing.toObject() : existing;
        let snapshot =
          existingObj.receiptSnapshot &&
          existingObj.receiptSnapshot.schemaVersion === 'dairyhub.receipt/v1'
            ? existingObj.receiptSnapshot
            : null;
        if (!snapshot && existingObj.receipt_num) {
          try {
            const duplicateFarmer = await Farmer.findOne({
              _id: existingObj.farmer_id || delta.farmer_id,
              cooperativeId: cooperative._id,
            }).session(session);
            let monthlyLitres = 0;
            try {
              const { getCumulativeMilkForMonth } = require('./cumulativeMilkService');
              const monthly = await getCumulativeMilkForMonth(
                existingObj.farmer_id || delta.farmer_id,
                cooperative._id,
                existingObj.timestamp_server || existingObj.timestamp_local || new Date(),
                existingObj.collectionShift || null,
                session
              );
              monthlyLitres = Number(monthly?.litres || 0);
            } catch {
              monthlyLitres = Number(existingObj.litres || 0);
            }
            snapshot = buildMilkReceiptSnapshot({
              transaction: existingObj,
              transactionId: existingObj._id,
              cooperative,
              farmer: duplicateFarmer,
              walletBalance:
                existingObj.wallet_balance_after != null
                  ? existingObj.wallet_balance_after
                  : null,
              cumulativeLitres: monthlyLitres,
              litres: existingObj.litres,
              rate: existingObj.rate,
              payout: existingObj.payout,
              collectionDate: existingObj.collectionDate,
              collectionShift: existingObj.collectionShift,
            });
          } catch {
            snapshot = null;
          }
        }
        canonicalData = deriveCanonicalMilkData(existingObj, {
          snapshot,
          farmerName: snapshot?.farmerName ?? null,
          farmerCode: snapshot?.farmerCode ?? null,
          cooperativeName: cooperative.name,
        });
      }
      results.push({
        idempotency_key: idempotencyKey,
        status: 'duplicate',
        data: canonicalData,
      });
      continue;
    }

    // ── 3. Basic validation ──────────────────────────────
    if ((delta.litres != null && Number(delta.litres) < 0) || (delta.quantity != null && Number(delta.quantity) < 0)) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'negative_value' });
      continue;
    }

    // ── 4. Determine collection date/shift (Africa/Nairobi) ──
    const timestampSource = delta.collectionTime || delta.timestamp_local || delta.collection_time;
    const timestampDate = timestampSource ? new Date(timestampSource) : null;
    const hasValidTimestamp = timestampDate && !Number.isNaN(timestampDate.getTime());

    const derivedDate = hasValidTimestamp
      ? getKenyaDateString(timestampDate)
      : getKenyaDateString();
    const derivedShift = hasValidTimestamp
      ? getKenyaShift(timestampDate)
      : getKenyaShift();

    let collectionDate = delta.collectionDate || delta.collection_date || null;
    if (collectionDate != null && collectionDate !== '') {
      collectionDate = String(collectionDate);
      if (!isValidDateString(collectionDate)) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_collection_date' });
        continue;
      }
      if (hasValidTimestamp && collectionDate !== derivedDate) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'collection_date_mismatch' });
        continue;
      }
    } else {
      collectionDate = derivedDate;
    }

    let collectionShift = delta.collectionShift || delta.collection_shift || null;
    if (collectionShift != null && collectionShift !== '') {
      if (collectionShift !== 'AM' && collectionShift !== 'PM') {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_collection_shift' });
        continue;
      }
      if (hasValidTimestamp && collectionShift !== derivedShift) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'collection_shift_mismatch' });
        continue;
      }
    } else {
      collectionShift = derivedShift;
    }

    let clientRateSnapshot = null;
    const rawRateSnapshot = delta.rate_snapshot ?? delta.rateSnapshot;
    if (rawRateSnapshot != null && rawRateSnapshot !== '') {
      const parsedRate = Number(rawRateSnapshot);
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_rate_snapshot' });
        continue;
      }
      clientRateSnapshot = parsedRate;
    }
    const rawRateVersionId = delta.rate_version_id ?? delta.rateVersionId ?? null;
    if (rawRateVersionId != null && String(rawRateVersionId).trim().length > 120) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_rate_version_id' });
      continue;
    }
    const rawClientId = delta.client_id ?? delta.clientId ?? null;
    if (rawClientId != null && String(rawClientId).trim().length > 160) {
      conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_client_id' });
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
    // Feed balance sales create deferred debt recovered in settlement; they
    // never immediately adjust the wallet and do not require wallet balance.
    const balanceAdjusted = false;

    // ── 8. Create the business record ─────────────────────
    let offlineFeedClosingDay = null;
    if (type === 'feed') {
      const rawCapturedClosingDay =
        delta.feedClosingDay ??
        delta.feed_closing_day ??
        delta.feedPeriod?.closingDay ??
        delta.feedPeriod?.closing_day ??
        delta.feedPolicy?.closingDay;
      let capturedClosingDay = null;
      if (rawCapturedClosingDay != null && rawCapturedClosingDay !== '') {
        const parsed = Number(rawCapturedClosingDay);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 28) {
          conflicts.push({ idempotency_key: idempotencyKey, reason: 'invalid_feed_closing_day' });
          continue;
        }
        capturedClosingDay = parsed;
      }

      const history = Array.isArray(cooperative.feedClosingDayHistory)
        ? cooperative.feedClosingDayHistory
          .filter((entry) => entry && Number.isInteger(Number(entry.closingDay)))
          .sort((a, b) => String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')))
        : [];
      if (history.length > 0) {
        const effective = [...history]
          .reverse()
          .find((entry) => !entry.effectiveFrom || String(entry.effectiveFrom) <= collectionDate);
        if (!effective) {
          conflicts.push({ idempotency_key: idempotencyKey, reason: 'feed_policy_unverifiable' });
          continue;
        }
        const effectiveClosingDay = Number(effective.closingDay);
        if (capturedClosingDay != null && capturedClosingDay !== effectiveClosingDay) {
          conflicts.push({ idempotency_key: idempotencyKey, reason: 'feed_policy_mismatch' });
          continue;
        }
        offlineFeedClosingDay = capturedClosingDay ?? effectiveClosingDay;
      } else {
        const currentClosingDay = Number(cooperative.feedClosingDay || 22);
        if (capturedClosingDay != null) {
          if (capturedClosingDay !== currentClosingDay) {
            conflicts.push({ idempotency_key: idempotencyKey, reason: 'feed_policy_unverifiable' });
            continue;
          }
          offlineFeedClosingDay = capturedClosingDay;
        } else {
          // Legacy delta without a captured policy reference and no recorded
          // history: preserve previously accepted sync behaviour. New clients
          // send the captured closing day and are validated above.
          offlineFeedClosingDay = currentClosingDay;
        }
      }
    }

    const purchaseTimestamp = hasValidTimestamp
      ? timestampDate
      : type === 'feed' && isValidDateString(collectionDate)
        ? parseKenyaDate(collectionDate)
        : new Date();
    const feedPeriodRaw =
      type === 'feed'
        ? getFeedPeriodForDate(purchaseTimestamp, offlineFeedClosingDay ?? cooperative.feedClosingDay)
        : null;
    const feedPeriod = feedPeriodRaw
      ? {
          closingDay: feedPeriodRaw.closingDay,
          businessDate: feedPeriodRaw.businessDate,
          periodKey: feedPeriodRaw.periodKey,
          periodStart: feedPeriodRaw.periodStart,
          periodEnd: feedPeriodRaw.periodEnd,
          periodEndExclusive: feedPeriodRaw.periodEndExclusive,
        }
      : undefined;

    const transactionData = {
      receipt_num:
        delta.receipt_num ||
        `SYNC-${String(cooperative._id).slice(-6)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      status: 'completed',
      server_seq_num: delta.server_seq_num || `SYNC-${cooperative._id}-${Date.now()}`,
      timestamp_local: hasValidTimestamp
        ? timestampDate
        : new Date(delta.timestamp_local || collectionDate),
      timestamp_server: purchaseTimestamp,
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
      feedAccountingModel:
        type === 'feed' && paymentMethod === 'balance'
          ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT
          : undefined,
      balanceAdjusted,
      rate_version_id: rateInfo.rate_version_id,
      cooperativeId: cooperative._id,
      zoneId: delta.zoneId || null,
      zone: delta.zone || '',
      collectionDate,
      collectionShift,
      clientRateSnapshot,
      clientRateVersionId:
        rawRateVersionId != null ? String(rawRateVersionId).trim() : undefined,
      clientId: rawClientId != null ? String(rawClientId).trim() : undefined,
      productName: type === 'feed' ? productDoc.name : undefined,
      unit: type === 'feed' ? (productDoc.unit || 'units') : undefined,
      collectedBy:
        type === 'feed' && typeof delta.collectedBy === 'string' && delta.collectedBy.trim()
          ? delta.collectedBy.trim().slice(0, 120)
          : undefined,
      feedPeriod,
      createdBy: actorId,
      entryMethod: 'pos',
      idempotency_key: idempotencyKey,
      device_id: deltaDevice || null,
      device_seq_num: delta.device_seq_num || 0,
      qr_hash: delta.qr_hash || null,
      digital_signature: delta.digital_signature || null,
    };

    const [tx] = await Transaction.create([transactionData], { session });
    let walletBalanceAfter = farmerDoc ? Number(farmerDoc.currentBalance || 0) : 0;

    // ── 9. Farmer ledger movement ─────────────────────────
    // Feed sales (cash or deferred-debt balance) never write a wallet Ledger
    // row. Keep the transaction balance snapshot aligned with the wallet
    // journal at the authoritative current position.
    if (type === 'feed' && farmerDoc) {
      const walletSnapshot = await getWalletBalance({
        cooperativeId: cooperative._id,
        farmerId: farmerDoc._id,
        session,
      });
      walletBalanceAfter = walletSnapshot.balance;
      await Transaction.updateOne(
        { _id: tx._id },
        { $set: { wallet_balance_before: walletBalanceAfter, wallet_balance_after: walletBalanceAfter } },
        { session }
      );
      tx.wallet_balance_before = walletBalanceAfter;
      tx.wallet_balance_after = walletBalanceAfter;
    }

    if (farmerDoc && type === 'milk') {
      const signedAmount = type === 'milk' ? amount : -amount;
      const posted = await postWalletMovements({
        cooperativeId: cooperative._id,
        farmerId: farmerDoc._id,
        session,
        allowNegativeBalance: type === 'milk' ? true : toBool(cooperative.allowNegativeBalances),
        insufficientBalanceMessage: `insufficient_balance:${idempotencyKey}`,
        movements: [{
          transactionId: tx._id,
          type: type === 'milk' ? 'MILK_CREDIT' : 'FEED_DEBIT',
          amount: signedAmount,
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
            businessDate: collectionDate,
            feedPeriod: type === 'feed' ? feedPeriod : undefined,
          },
          timestamp: new Date(),
          businessDate: collectionDate,
        }],
      });
      const { previousBalance, newBalance, entry: ledgerEntry } = posted;
      walletBalanceAfter = newBalance;

      const txSet = {
        wallet_balance_before: previousBalance,
        wallet_balance_after: newBalance,
      };
      let milkSnapshot = null;
      let milkIntent = null;
      if (type === 'milk') {
        txSet.rate = rateInfo.rate;
        let monthlyLitres = Number(litres || 0);
        try {
          const { getCumulativeMilkForMonth } = require('./cumulativeMilkService');
          const monthly = await getCumulativeMilkForMonth(
            farmerDoc._id,
            cooperative._id,
            transactionData.timestamp_server || new Date(),
            collectionShift,
            session
          );
          monthlyLitres = Number(monthly?.litres || litres || 0);
        } catch {
          monthlyLitres = Number(litres || 0);
        }
        milkSnapshot = buildMilkReceiptSnapshot({
          transaction: {
            ...transactionData,
            _id: tx._id,
            receipt_num: transactionData.receipt_num,
            server_seq_num: transactionData.server_seq_num,
          },
          transactionId: tx._id,
          cooperative,
          farmer: farmerDoc,
          walletBalance: newBalance,
          cumulativeLitres: monthlyLitres,
          litres,
          rate: rateInfo.rate,
          payout: amount,
          collectionDate,
          collectionShift,
        });
        txSet.receiptSnapshot = milkSnapshot;
        milkIntent = farmerDoc.phone
          ? {
              status: 'pending',
              idempotency_key: `milk_receipt:${tx._id}`,
              recipient: farmerDoc.phone,
              farmer_id: String(farmerDoc._id),
              farmer_name: farmerDoc.name || '',
              receipt_number: tx.receipt_num,
              transaction_id: String(tx._id),
              message: milkSnapshot.sms,
              cumulative_litres: monthlyLitres,
              metadata: {
                transactionId: String(tx._id),
                receiptNumber: tx.receipt_num,
                litres,
                payout: amount,
                cumulativeMilk: monthlyLitres,
              },
            }
          : {
              status: 'not_requested',
              idempotency_key: null,
              receipt_number: tx.receipt_num,
              transaction_id: String(tx._id),
            };
        txSet.sms_receipt_intent = milkIntent;
      }

      await Transaction.updateOne(
        { _id: tx._id },
        { $set: txSet },
        { session }
      );
      if (milkSnapshot) {
        tx.rate = rateInfo.rate;
        tx.receiptSnapshot = milkSnapshot;
        tx.sms_receipt_intent = milkIntent;
        tx.wallet_balance_before = previousBalance;
        tx.wallet_balance_after = newBalance;
      }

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
        { returnDocument: 'after', session }
      );
      if (!updated) {
        // Abort the whole batch rather than committing a transaction whose
        // stock movement failed.
        throw new Error(`insufficient_stock_or_invalid_product:${idempotencyKey}`);
      }
    }

    if (type === 'feed') {
      let allocation = null;
      if (paymentMethod === 'balance' && farmerDoc) {
        allocation = await createOriginalAllocationForTransaction({
          transaction: {
            ...tx.toObject?.() ?? tx,
            cooperativeId: cooperative._id,
            farmer_id: farmerDoc._id,
            type: 'feed',
            status: 'completed',
            paymentMethod,
            cost: amount,
            quantity,
            feedPeriod,
            receipt_num: transactionData.receipt_num,
            product_id: productDoc._id,
          },
          cooperativeId: cooperative._id,
          createdBy: actorId,
          reason: `Feed purchase ${transactionData.receipt_num} (sync)`,
          session,
        });
      }
      const recoveryPeriod = allocation
        ? {
            year: allocation.year,
            month: allocation.month,
            label: formatSettlementPeriodLabel(allocation.year, allocation.month),
          }
        : null;
      const accountingModel =
        paymentMethod === 'balance'
          ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT
          : FEED_ACCOUNTING_MODELS.CASH_SALE;
      const receiptSnapshot = {
        cooperativeName: cooperative.name,
        receiptNumber: tx.receipt_num,
        farmerName: farmerDoc?.name || '',
        farmerCode: farmerDoc?.farmer_code || farmerDoc?.code || '',
        items: [{
          productName: productDoc.name,
          quantity,
          unit: productDoc.unit || 'units',
          category: transactionData.category,
          unitPrice,
          lineTotal: amount,
        }],
        total: amount,
        walletBalance: farmerDoc ? walletBalanceAfter : 0,
        paymentMethod,
        collectedBy: transactionData.collectedBy || '',
        issuedAt: purchaseTimestamp.toISOString(),
        transactionReference: String(tx._id),
        feedAccountingModel: accountingModel,
        walletUnchanged: true,
        outstandingFeedDebt: paymentMethod === 'balance' ? amount : 0,
        recoveryPeriod,
      };
      const feedSmsReceipt = farmerDoc?.phone
        ? formatFeedReceipt({
            cooperativeName: receiptSnapshot.cooperativeName,
            receiptNumber: receiptSnapshot.receiptNumber,
            farmerName: receiptSnapshot.farmerName,
            farmerCode: receiptSnapshot.farmerCode,
            items: receiptSnapshot.items,
            total: receiptSnapshot.total,
            walletBalance: receiptSnapshot.walletBalance,
            paymentMethod: receiptSnapshot.paymentMethod,
            collectedBy: receiptSnapshot.collectedBy,
            issuedAt: receiptSnapshot.issuedAt,
            transactionReference: receiptSnapshot.transactionReference,
            feedAccountingModel: receiptSnapshot.feedAccountingModel,
            recoveryYear: recoveryPeriod?.year ?? null,
            recoveryMonth: recoveryPeriod?.month ?? null,
            recoveryPeriodLabel: recoveryPeriod?.label ?? null,
            outstandingFeedDebt: receiptSnapshot.outstandingFeedDebt,
          })
        : null;
      const feedSmsIntent = farmerDoc?.phone
        ? {
            status: 'pending',
            idempotency_key: `feed_purchase:${tx._id}`,
            recipient: farmerDoc.phone,
            farmer_id: String(farmerDoc._id),
            farmer_name: farmerDoc.name || '',
            receipt_number: tx.receipt_num,
            transaction_id: String(tx._id),
            message: feedSmsReceipt.sms,
            metadata: {
              transactionId: String(tx._id),
              receiptNumber: tx.receipt_num,
              purchaseId: tx.purchaseId ? String(tx.purchaseId) : null,
              totalCost: amount,
              feedAccountingModel: accountingModel,
              recoveryPeriod,
            },
          }
        : {
            status: 'not_requested',
            idempotency_key: null,
            receipt_number: tx.receipt_num,
            transaction_id: String(tx._id),
          };
      await Transaction.updateOne(
        { _id: tx._id },
        { $set: { receiptSnapshot, sms_receipt_intent: feedSmsIntent } },
        { session }
      );
      tx.receiptSnapshot = receiptSnapshot;
      tx.sms_receipt_intent = feedSmsIntent;
      if (allocation) {
        tx.feedDebt = {
          allocatedAmount: amount,
          outstandingAmount: amount,
          recoveredAmount: 0,
          reversedAmount: 0,
          recoveryPeriod,
        };
      }
    }

    const resultData =
      type === 'milk'
        ? deriveCanonicalMilkData(tx, {
            snapshot: tx.receiptSnapshot || null,
            farmerName: farmerDoc?.name || null,
            farmerCode: farmerDoc?.farmer_code || farmerDoc?.code || null,
            cooperativeName: cooperative.name,
          })
        : tx;
    results.push({
      idempotency_key: idempotencyKey,
      status: 'success',
      data: resultData,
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
