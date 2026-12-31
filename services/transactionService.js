// services/transactionService.js
const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const RateVersion = require('../models/rateVersion');
const Counter = require('../models/counter');
const Ledger = require('../models/ledger');
const Zone = require('../models/zone');
const receiptService = require('./receiptService');
const qrService = require('./qrService');
const logger = require('../utils/logger');
const FRAUD_CONFIG = require('../config/fraudConfig');
const { postWalletMovements, runWalletTransaction } = require('../utils/walletLedger');
const { WALLET_TYPES } = require('../models/ledgerTypes');
const { formatMilkReceipt, formatFeedReceipt } = require('../utils/receiptFormatter');
const {
  buildMilkReceiptSnapshot,
  buildSmsReceiptIdempotencyKey,
} = require('./milkReceiptContract');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator'); // ← new
const Cooperative = require('../models/cooperative');
const smsService = require('./smsService');
const { assertNotPurgedIdempotencyKey } = require('../utils/purgedTransactionGuard');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const { round2 } = require('./settlementMath');
const {
  FEED_ACCOUNTING_MODELS,
  getFeedAccountingModel,
  isDeferredFeedDebt,
  serializeFeedAllocation,
  summarizeFeedAllocations,
  formatSettlementPeriodLabel,
} = require('./feedDebtService');

const {
  parseKenyaDate,
  isValidDateString,
  getKenyaDateString,
  getKenyaHour,
  getKenyaShift,
} = require('../utils/dateUtils');

// ... rest of the file (getActiveRateVersion, recordMilkTransaction, etc.)

// ─── Rate lookup (requires effectiveDate) ──────────────────
const getActiveRateVersion = async (cooperativeId, type = 'milk', effectiveDate) => {
  if (!effectiveDate) {
    throw new Error('effectiveDate is required');
  }

  if (!isValidDateString(effectiveDate)) {
    throw new Error('Invalid effective date. Expected YYYY-MM-DD with a real date.');
  }

  const targetDate = parseKenyaDate(effectiveDate);

  const activeRate = await RateVersion.findOne({
    cooperativeId,
    type,
    effective_date: { $lte: targetDate }
  })
    .sort({ effective_date: -1, _id: -1 })
    .lean();

  if (!activeRate) {
    throw new Error(`No active ${type} rate found for ${effectiveDate}`);
  }

  return {
    rate_version_id: activeRate._id,
    rate: activeRate.rate,
    effective_date: activeRate.effective_date,
  };
};




const generateServerSeqNum = async (branch_id) => {
  const safeBranch = branch_id || 'DEFAULT';
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const key = `server_tx_seq_${safeBranch}_${year}${month}${day}`;

  const counter = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { sequence: 1 } },
    { returnDocument: 'after', upsert: true }
  );
  return `${safeBranch}-${year}${month}${day}-${String(counter.sequence).padStart(6, '0')}`;
};

const checkDailyFraudLimit = async (farmer_id, litres) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);

  const transactions = await Transaction.find({
    farmer_id,
    timestamp_server: { $gte: today, $lt: tomorrow },
    type: 'milk',
  }).select('litres');

  const currentTotal = transactions.reduce((sum, tx) => sum + tx.litres, 0);
  if (currentTotal + litres > FRAUD_CONFIG.MAX_MILK_PER_DAY) {
    throw new Error(`Daily milk limit exceeded. Max ${FRAUD_CONFIG.MAX_MILK_PER_DAY}L per day`);
  }
  return currentTotal;
};

const recordMilkTransactionWithSession = async (data, session) => {
  let farmer;
  let transaction;
  let receiptNum;
  let payout;
  let newBalance;
  let previousBalance;
  let cooperativeId;
  let farmer_id;
  let ledgerEntry;
  let effectiveDate;
  let collectionShift = 'AM';
  let litresNum;
  let cooperative; // reused later
  let smsQueueStatus = 'not_requested';
  let receiptSnapshot = null;
  let smsReceiptIntent = null;

  try {
    const {
      farmer_code,
      litres,
      porter_id,
      zone,
      device_id,
      farmer_id: fId,
      branch_id,
      device_seq_num,
      timestamp_local,
      cooperativeId: coopId,
      userId,
      clientIdempotencyKey,
      collectionDate: clientCollectionDate,
      collectionShift: clientCollectionShift,
      collectionTime: clientCollectionTime,
      rateSnapshot: clientRateSnapshot,
      rateVersionId: clientRateVersionId,
      clientId,
    } = data;

    cooperativeId = coopId;
    farmer_id = fId;

    if (!userId) {
      throw new Error('User ID (userId) is required for ledger entry');
    }
    if (!device_id) {
      throw new Error('device_id is required');
    }

    // ── 1. Validation ──────────────────────────────────
    litresNum = parseFloat(litres);
    if (isNaN(litresNum) || litresNum < FRAUD_CONFIG.MIN_MILK_THRESHOLD) {
      throw new Error(`Milk quantity must be at least ${FRAUD_CONFIG.MIN_MILK_THRESHOLD}L`);
    }
    if (litresNum > FRAUD_CONFIG.MAX_MILK_PER_TRANSACTION) {
      throw new Error(`Milk quantity cannot exceed ${FRAUD_CONFIG.MAX_MILK_PER_TRANSACTION}L per transaction`);
    }

    // ── 2. Request-level idempotency ───────────────────
    const requestIdempotencyKey =
      clientIdempotencyKey ||
      (device_seq_num != null
        ? `milk:${cooperativeId}:${device_id}:${device_seq_num}`
        : null);

    if (requestIdempotencyKey) {
      await assertNotPurgedIdempotencyKey(cooperativeId, requestIdempotencyKey, session, {
        deviceId: device_id, deviceSeqNum: device_seq_num,
      });
      const existing = await Transaction.findOne({
        cooperativeId,
        idempotency_key: requestIdempotencyKey,
        type: 'milk',
      }).session(session);

      if (existing) {
        const coopDoc = await Cooperative.findById(cooperativeId).lean();
        const farmerDoc = await Farmer.findOne({ _id: farmer_id, cooperativeId }).lean();

        const { getCumulativeMilkForMonth } = require('./cumulativeMilkService');
        const monthly = await getCumulativeMilkForMonth(
          farmer_id,
          cooperativeId,
          existing.timestamp_server || new Date()
        );

        const historicalBalance =
          existing.wallet_balance_after != null
            ? existing.wallet_balance_after
            : null;

        const existingSnapshot =
          existing.receiptSnapshot &&
          existing.receiptSnapshot.schemaVersion === 'dairyhub.receipt/v1'
            ? existing.receiptSnapshot
            : null;
        receiptSnapshot =
          existingSnapshot ||
          buildMilkReceiptSnapshot({
            transaction: existing,
            transactionId: existing._id,
            cooperative: coopDoc,
            farmer: farmerDoc,
            walletBalance: historicalBalance,
            cumulativeLitres: monthly.litres,
            litres: existing.litres,
            rate: existing.rate,
            payout: existing.payout,
            collectionDate: existing.collectionDate,
            collectionShift: existing.collectionShift,
          });
        const receipt = {
          sms: receiptSnapshot.sms,
          printable: receiptSnapshot.printable,
          document: receiptSnapshot.document,
          copies: receiptSnapshot.copies,
          smsLength: receiptSnapshot.sms ? receiptSnapshot.sms.length : 0,
          isReprint: false,
        };

        let smsQueueStatus = 'not_duplicated';
        let smsResult = null;
        if (existing.sms_receipt_intent?.status === 'pending') {
          // Crash between commit and queueing: replay recovers the durable
          // pending intent idempotently with the same OutboundSms key.
          smsResult = await queueMilkReceiptSmsForTransaction(existing, {
            allowLegacySend: false,
          });
          smsQueueStatus = smsResult.status;
        }

        return {
          __abortWalletTransaction: true,
          value: {
          transaction: existing,
          receiptNum: existing.receipt_num,
          serverSeqNum: existing.server_seq_num,
          qrUrl: qrService.generateQRUrl(existing.receipt_num),
          qrImage: null,
          payout: existing.payout,
          rate: receiptSnapshot.rate ?? existing.rate ?? null,
          farmer_code: farmerDoc?.farmer_code || farmerDoc?.code,
          farmer_name: farmerDoc?.name,
          previousBalance: existing.wallet_balance_before ?? null,
          newBalance: historicalBalance,
          ledgerEntry: null,
          receipt,
          receiptSnapshot,
          duplicate: true,
          smsQueueStatus,
          ...(smsResult?.jobId ? { smsJobId: smsResult.jobId } : {}),
          },
        };
      }
    }

    // ── 3. Derive and verify effective date / shift (Africa/Nairobi) ──
    // collectionTime/timestamp_local is the captured delivery time. Explicit
    // client date/shift metadata is audit input only and must agree with that
    // timestamp; it can never move a delivery into another business day/shift.
    const timestampSource = clientCollectionTime || timestamp_local;
    const dateObj = timestampSource ? new Date(timestampSource) : null;
    const hasValidTimestamp = dateObj && !isNaN(dateObj.getTime());
    const derivedDate = hasValidTimestamp
      ? getKenyaDateString(dateObj)
      : getKenyaDateString();
    const derivedShift = hasValidTimestamp
      ? getKenyaShift(dateObj)
      : getKenyaShift(new Date());

    if (clientCollectionDate != null && clientCollectionDate !== '') {
      if (!isValidDateString(String(clientCollectionDate))) {
        throw new Error('Invalid collectionDate. Expected YYYY-MM-DD.');
      }
      if (hasValidTimestamp && String(clientCollectionDate) !== derivedDate) {
        throw new Error('collectionDate does not match collectionTime in Africa/Nairobi');
      }
      effectiveDate = String(clientCollectionDate);
    } else if (hasValidTimestamp) {
      effectiveDate = derivedDate;
    } else {
      logger.warn("timestamp_local missing or invalid; using today's Nairobi date");
      effectiveDate = derivedDate;
    }

    if (clientCollectionShift != null && clientCollectionShift !== '') {
      if (clientCollectionShift !== 'AM' && clientCollectionShift !== 'PM') {
        throw new Error('Invalid collectionShift. Expected AM or PM.');
      }
      if (hasValidTimestamp && clientCollectionShift !== derivedShift) {
        throw new Error('collectionShift does not match collectionTime in Africa/Nairobi');
      }
      collectionShift = clientCollectionShift;
    } else {
      collectionShift = derivedShift;
    }

    let safeClientRateSnapshot = null;
    if (clientRateSnapshot != null && clientRateSnapshot !== '') {
      const parsedRate = Number(clientRateSnapshot);
      if (!Number.isFinite(parsedRate) || parsedRate < 0) {
        throw new Error('Invalid rateSnapshot. Expected a non-negative number.');
      }
      safeClientRateSnapshot = parsedRate;
    }
    if (clientRateVersionId != null && String(clientRateVersionId).trim().length > 120) {
      throw new Error('rateVersionId must be 120 characters or fewer');
    }
    if (clientId != null && String(clientId).trim().length > 160) {
      throw new Error('clientId must be 160 characters or fewer');
    }

    // ── 4. Rate lookup (authoritative server rate) ───────
    const rateInfo = await getActiveRateVersion(cooperativeId, 'milk', effectiveDate);
    payout = parseFloat((litresNum * rateInfo.rate).toFixed(2));

    await checkDailyFraudLimit(farmer_id, litresNum);

    // ── 5. Load cooperative once (reuse later) ─────────
    cooperative = await Cooperative.findById(cooperativeId)
      .session(session)
      .lean();
    if (!cooperative) {
      throw new Error('Cooperative not found');
    }

    // ── 6. Generate receipt number (new coded format) ──
    receiptNum = await generateReceiptNum(cooperative.name);
    const serverSeqNum = await generateServerSeqNum(branch_id);

    const qrHash = qrService.generateHMAC(`${receiptNum}${serverSeqNum}`);
    const signatureData = {
      farmer_code,
      litres: litresNum,
      payout,
      rate: rateInfo.rate,
      rate_version_id: rateInfo.rate_version_id,
      receiptNum,
      server_seq_num: serverSeqNum,
      porter_id,
      device_id,
      zone,
      branch_id,
      timestamp: Date.now(),
    };
    const digitalSignature = qrService.generateHMAC(signatureData);

    // ── 7. Farmer (under session) ──────────────────────
    farmer = await Farmer.findOne({ _id: farmer_id, cooperativeId }).session(session);
    if (!farmer) {
      throw new Error('Farmer not found');
    }

    // Porter must belong to the same cooperative.
    if (porter_id) {
      const porter = await Porter.findOne({ _id: porter_id, cooperativeId })
        .select('_id')
        .session(session);
      if (!porter) {
        throw new Error('Porter not found in this cooperative');
      }
    }

    // ── 8. Zone resolution ─────────────────────────────
    let zoneId = null;
    let zoneName = '';
    if (zone) {
      const zoneDoc = await Zone.findOne({ _id: zone, cooperativeId }).session(session);
      if (zoneDoc) {
        zoneId = zoneDoc._id;
        zoneName = zoneDoc.name;
      } else if (mongoose.Types.ObjectId.isValid(zone)) {
        throw new Error('Zone not found in this cooperative');
      } else {
        zoneName = zone;
      }
    } else {
      zoneId = farmer.zoneId || null;
      zoneName = farmer.zoneName || '';
    }

    // ── 9. Starting snapshot for Transaction metadata ──
    previousBalance = Number(farmer.currentBalance || 0);
    newBalance = previousBalance + payout;

    // ── 10. Create Transaction ─────────────────────────
    const finalKey =
      requestIdempotencyKey ||
      `${device_id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    [transaction] = await Transaction.create(
      [{
        device_id,
        receipt_num: receiptNum,
        qr_hash: qrHash,
        status: 'completed',
        device_seq_num,
        server_seq_num: serverSeqNum,
        timestamp_local: hasValidTimestamp
          ? dateObj
          : (timestamp_local ? new Date(timestamp_local) : new Date()),
        timestamp_server: new Date(),
        digital_signature: digitalSignature,
        idempotency_key: finalKey,
        soft_delta: 0,
        type: 'milk',
        litres: litresNum,
        quantity: 0,
        payout,
        rate: rateInfo.rate,
        cost: 0,
        farmer_id,
        rate_version_id: rateInfo.rate_version_id,
        porter_id,
        zone: zoneName || farmer.zoneName || zone || '',
        zoneId: zoneId || farmer.zoneId || null,
        branch_id,
        cooperativeId,
        createdBy: userId,
        collectionDate: effectiveDate,
        collectionShift,
        clientRateSnapshot: safeClientRateSnapshot,
        clientRateVersionId:
          clientRateVersionId || data.rate_version_id
            ? String(clientRateVersionId || data.rate_version_id)
            : undefined,
        clientId: clientId || data.client_id || undefined,
        wallet_balance_before: previousBalance,
        wallet_balance_after: newBalance,
      }],
      { session }
    );

    // ── 11. Guarded wallet journal + Farmer projection ──
    const posted = await postWalletMovements({
      cooperativeId,
      farmerId: farmer_id,
      session,
      conflictMessage: 'Farmer wallet changed concurrently during milk collection. Retry with a fresh read.',
      movements: [{
        transactionId: transaction._id,
        type: 'MILK_CREDIT',
        amount: payout,
        idempotencyKey: `milk_ledger:${finalKey}`,
        description: `Milk delivery ${receiptNum}`,
        reference: receiptNum,
        createdBy: userId,
        metadata: {
          litres: litresNum,
          rate: rateInfo.rate,
          rate_version_id: rateInfo.rate_version_id,
          device_id,
          porter_id,
          zone: zoneName || farmer.zoneName || zone || '',
          zoneId: zoneId || farmer.zoneId || null,
          collectionDate: effectiveDate,
          collectionShift,
        },
        businessDate: effectiveDate,
        timestamp: new Date(),
      }],
    });
    ledgerEntry = posted.entry;
    previousBalance = posted.previousBalance;
    newBalance = posted.newBalance;

    // ── 13. Porter totals ──────────────────────────────
    if (porter_id) {
      await Porter.updateOne(
        { _id: porter_id, cooperativeId },
        {
          $inc: {
            'totals.litresCollected': litresNum,
            'totals.transactionsCount': 1,
          },
        },
        { session }
      );
    }

    // ── 13b. Durable canonical receipt + SMS intent (atomic with commit) ──
    let cumulativeLitres = litresNum;
    try {
      const { getCumulativeMilkForMonth } = require('./cumulativeMilkService');
      const monthlyForCommit = await getCumulativeMilkForMonth(
        farmer_id,
        cooperativeId,
        transaction.timestamp_server || new Date(),
        collectionShift,
        session
      );
      cumulativeLitres = Number(monthlyForCommit?.litres ?? litresNum);
    } catch {
      cumulativeLitres = litresNum;
    }
    receiptSnapshot = buildMilkReceiptSnapshot({
      transaction: {
        ...(transaction.toObject ? transaction.toObject() : transaction),
        receipt_num: receiptNum,
        collectionDate: transaction.collectionDate || effectiveDate,
        collectionShift,
      },
      transactionId: transaction._id,
      cooperative,
      farmer,
      walletBalance: newBalance,
      cumulativeLitres,
      litres: litresNum,
      rate: rateInfo.rate,
      payout,
      collectionDate: transaction.collectionDate || effectiveDate,
      collectionShift,
    });
    smsReceiptIntent = farmer.phone
      ? {
          status: 'pending',
          idempotency_key: buildSmsReceiptIdempotencyKey(transaction._id),
          recipient: farmer.phone,
          farmer_id: String(farmer_id),
          farmer_name: farmer.name || '',
          receipt_number: receiptNum,
          transaction_id: String(transaction._id),
          message: receiptSnapshot.sms,
          cumulative_litres: cumulativeLitres,
          metadata: {
            transactionId: transaction._id.toString(),
            receiptNumber: receiptNum,
            litres: litresNum,
            payout,
            cumulativeMilk: cumulativeLitres,
          },
        }
      : {
          status: 'not_requested',
          idempotency_key: null,
          receipt_number: receiptNum,
          transaction_id: String(transaction._id),
        };
    await Transaction.updateOne(
      { _id: transaction._id },
      {
        $set: {
          rate: rateInfo.rate,
          receiptSnapshot,
          sms_receipt_intent: smsReceiptIntent,
          wallet_balance_before: previousBalance,
          wallet_balance_after: newBalance,
        },
      },
      { session }
    );
    try {
      transaction.rate = rateInfo.rate;
      transaction.receiptSnapshot = receiptSnapshot;
      transaction.sms_receipt_intent = smsReceiptIntent;
      transaction.wallet_balance_before = previousBalance;
      transaction.wallet_balance_after = newBalance;
    } catch { /* plain object documents are fine */ }

    return {
      transaction,
      farmer,
      cooperativeId,
      farmer_id,
      receiptSnapshot,
      cumulativeLitres,
      receiptNum,
      payout,
      previousBalance,
      newBalance,
      ledgerEntry,
      rate: rateInfo.rate,
      litresNum,
      smsReceiptIntent,
    };
  } catch (error) {
    logger.error('Milk transaction failed', {
      error: error.message,
      stack: error.stack,
    });
    throw error;
  }
};

const recordMilkTransaction = async (data) => {
  const outcome = await runWalletTransaction(async (session) => (
    recordMilkTransactionWithSession(data, session)
  ), { maxAttempts: 3 });

  if (outcome && outcome.duplicate) {
    return outcome;
  }

  const {
    transaction,
    farmer,
    cooperativeId,
    farmer_id,
    receiptSnapshot,
    cumulativeLitres,
    receiptNum,
    payout,
    previousBalance,
    newBalance,
    ledgerEntry,
    rate,
    smsReceiptIntent,
  } = outcome;

  // =====================================================
  // OUTSIDE TRANSACTION – SMS failure must not roll back
  // =====================================================
  const receipt = {
    sms: receiptSnapshot.sms,
    printable: receiptSnapshot.printable,
    document: receiptSnapshot.document,
    copies: receiptSnapshot.copies,
    smsLength: receiptSnapshot.sms ? receiptSnapshot.sms.length : 0,
    isReprint: false,
  };
  const monthly = { litres: cumulativeLitres };
  const smsResult = await queueMilkReceiptSmsForTransaction(transaction, {
    allowLegacySend: true,
  });
  let smsQueueStatus = smsResult.status;
  if (smsQueueStatus === 'queued') {
    logger.info('Milk SMS queued', {
      jobId: smsResult.jobId,
      phone: farmer.phone,
      duplicate: !!smsResult.duplicate,
    });
  }

  let qrImage = null;
  try {
    const qrResult = await qrService.generateQRForTransaction(
      transaction._id,
      cooperativeId
    );
    qrImage = qrResult.qrImage;
  } catch (err) {
    logger.warn('QR generation failed', {
      transactionId: transaction._id,
      error: err.message,
    });
  }

  const updatedFarmer = await Farmer.findById(farmer_id).lean();

  logger.info('Milk transaction complete', {
    transactionId: transaction._id,
    farmerId: farmer._id,
    farmerCode: farmer.farmer_code || farmer.code || '',
    farmerName: farmer.name,
    receiptNum,
    litres: transaction.litres,
    payout,
    previousBalance,
    newBalance,
    cumulativeMilk: monthly.litres,
  });

  return {
    transaction,
    receiptNum,
    serverSeqNum: transaction.server_seq_num,
    qrUrl: qrService.generateQRUrl(receiptNum),
    qrImage,
    payout,
    farmer_code: farmer.farmer_code || farmer.code,
    farmer_name: updatedFarmer?.name,
    previousBalance,
    newBalance,
    ledgerEntry,
    receipt,
    receiptSnapshot,
    rate,
    duplicate: false,
    smsQueueStatus,
  };
};

/**
 * Queue the backend-owned milk receipt SMS after a transaction has been
 * committed (used by /sync/batch and /pos/sync). The OutboundSms idempotency
 * key is the transaction id, so retries/replays can never send a duplicate.
 */
const updateMilkSmsIntent = async (txId, patch, expectedStatus = 'pending') => {
  if (!txId) return;
  const set = {};
  for (const [key, value] of Object.entries(patch)) {
    set[`sms_receipt_intent.${key}`] = value;
  }
  try {
    await Transaction.updateOne(
      { _id: txId, 'sms_receipt_intent.status': expectedStatus },
      { $set: set }
    );
  } catch (err) {
    logger.warn('Could not persist milk SMS intent transition', {
      transactionId: txId,
      error: err.message,
    });
  }
};

/**
 * Queue the backend-owned milk receipt SMS after a transaction has been
 * committed. The durable sms_receipt_intent is the source of truth and the
 * OutboundSms deterministic key prevents duplicate farmer SMS across retries,
 * replay or a crash between queueing and intent-status persistence.
 */
const queueMilkReceiptSmsForTransaction = async (transaction, options = {}) => {
  if (!transaction || transaction.type !== 'milk') {
    return { status: 'not_requested' };
  }
  const txObj =
    typeof transaction.toObject === 'function' ? transaction.toObject() : transaction;
  const txId = txObj._id || txObj.id;
  const intent = txObj.sms_receipt_intent;

  if (intent && intent.status && intent.status !== 'pending') {
    return {
      status: intent.status === 'queued'
        ? 'queued'
        : intent.status === 'disabled'
          ? 'disabled'
          : 'not_requested',
      jobId: intent.job_id ? String(intent.job_id) : null,
      duplicate: true,
      alreadyProcessed: true,
    };
  }
  if (!intent && options.allowLegacySend === false) {
    return { status: 'not_requested' };
  }

  try {
    let recipient = intent?.recipient || null;
    let message = intent?.message || null;
    let idempotencyKey = intent?.idempotency_key || null;
    let metadata = intent?.metadata || null;
    let farmerId = intent?.farmer_id || txObj.farmer_id;

    if (!recipient || !message) {
      const farmerDoc =
        options.farmerDoc ||
        (await Farmer.findById(txObj.farmer_id).lean());
      if (!farmerDoc?.phone) {
        if (intent) await updateMilkSmsIntent(txId, { status: 'not_requested' });
        return { status: 'not_requested' };
      }
      const cooperativeDoc =
        options.cooperativeDoc ||
        (await Cooperative.findById(txObj.cooperativeId).lean());

      let cumulativeLitres = txObj.receiptSnapshot?.cumulativeMilk;
      if (cumulativeLitres == null) {
        try {
          const { getCumulativeMilkForMonth } = require('./cumulativeMilkService');
          const monthly = await getCumulativeMilkForMonth(
            txObj.farmer_id,
            txObj.cooperativeId,
            txObj.timestamp_server || new Date()
          );
          cumulativeLitres = Number(monthly?.litres || 0);
        } catch {
          cumulativeLitres = 0;
        }
      }
      const receipt = formatMilkReceipt({
        cooperativeName: cooperativeDoc?.name || 'COOPERATIVE',
        receiptNumber: txObj.receipt_num,
        farmerName: farmerDoc.name || '',
        farmerCode: farmerDoc.farmer_code || farmerDoc.code || '',
        litres: txObj.litres,
        rate: txObj.rate ?? txObj.receiptSnapshot?.rate,
        payout: txObj.payout,
        walletBalance:
          txObj.wallet_balance_after != null
            ? txObj.wallet_balance_after
            : null,
        cumulativeMilk: cumulativeLitres,
        collectionDate: txObj.collectionDate,
        collectionShift: txObj.collectionShift || 'AM',
      });
      recipient = farmerDoc.phone;
      message = receipt.sms;
      idempotencyKey = idempotencyKey || `milk_receipt:${txId}`;
      metadata = metadata || {
        transactionId: String(txId),
        receiptNumber: txObj.receipt_num,
        litres: txObj.litres,
        payout: txObj.payout,
        cumulativeMilk: cumulativeLitres,
      };
      farmerId = txObj.farmer_id;
    }

    const smsResult = await smsService.sendSMS({
      to: recipient,
      message,
      from: process.env.CELCOM_SENDER_ID || 'JOMUGITAGRI',
      type: 'milk_receipt',
      cooperativeId: txObj.cooperativeId,
      farmerId,
      priority: 80,
      idempotencyKey: idempotencyKey || buildSmsReceiptIdempotencyKey(txId),
      metadata: metadata || {
        transactionId: String(txId),
        receiptNumber: txObj.receipt_num,
        litres: txObj.litres,
        payout: txObj.payout,
      },
    });

    if (smsResult?.queued) {
      const jobId = smsResult.jobId ? String(smsResult.jobId) : null;
      if (intent) {
        await updateMilkSmsIntent(txId, {
          status: 'queued',
          job_id: jobId,
          queued_at: new Date().toISOString(),
          last_error: null,
        });
      }
      return {
        status: 'queued',
        jobId,
        duplicate: !!smsResult.duplicate,
      };
    }
    if (intent) {
      await updateMilkSmsIntent(txId, { status: 'not_requested' });
    }
    return { status: 'not_requested' };
  } catch (smsError) {
    if (smsError.code === 'SMS_DISABLED') {
      if (intent) await updateMilkSmsIntent(txId, { status: 'disabled' });
      return { status: 'disabled' };
    }
    if (intent) {
      await updateMilkSmsIntent(txId, {
        last_error: smsError.message || 'SMS queue failed',
        last_attempt_at: new Date().toISOString(),
      });
    }
    logger.error('Milk SMS failed after committed transaction', {
      transactionId: txId,
      error: smsError.message,
    });
    return { status: 'unknown' };
  }
};

/**
 * Queue the feed purchase/receipt SMS after a sync commit. Uses the same
 * deterministic OutboundSms key as the live feed purchase path
 * (`feed_purchase:<first transaction id>`), so retries and duplicate syncs can
 * never queue a second farmer message. The returned status reports queueing,
 * never delivery.
 */
const queueFeedReceiptSmsForTransaction = async (transaction, options = {}) => {
  if (!transaction || transaction.type !== 'feed') {
    return { status: 'not_requested' };
  }
  const txObj =
    typeof transaction.toObject === 'function' ? transaction.toObject() : transaction;
  const txId = txObj._id || txObj.id;
  if (!txId) return { status: 'not_requested' };
  const intent = txObj.sms_receipt_intent;

  if (intent && intent.status && intent.status !== 'pending') {
    return {
      status: intent.status === 'queued'
        ? 'queued'
        : intent.status === 'disabled'
          ? 'disabled'
          : 'not_requested',
      jobId: intent.job_id ? String(intent.job_id) : null,
      duplicate: true,
      alreadyProcessed: true,
    };
  }
  if (!intent && options.allowLegacySend === false) {
    return { status: 'not_requested' };
  }

  try {
    let recipient = intent?.recipient || null;
    let message = intent?.message || null;
    let idempotencyKey = intent?.idempotency_key || null;
    let metadata = intent?.metadata || null;
    let farmerId = intent?.farmer_id || txObj.farmer_id;

    if (!recipient || !message) {
      const farmerDoc =
        options.farmerDoc ||
        (await Farmer.findById(txObj.farmer_id).lean());
      if (!farmerDoc?.phone) {
        if (intent) await updateMilkSmsIntent(txId, { status: 'not_requested' });
        return { status: 'not_requested' };
      }
      const cooperativeDoc =
        options.cooperativeDoc ||
        (await Cooperative.findById(txObj.cooperativeId).lean());
      const snapshot = txObj.receiptSnapshot || {};
      const accountingModel =
        snapshot.feedAccountingModel || getFeedAccountingModel(txObj);
      const isDeferred = accountingModel === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT;
      const recoveryPeriod =
        snapshot.recoveryPeriod ||
        txObj.feedDebt?.recoveryPeriod ||
        null;
      const recoveryYear =
        recoveryPeriod?.year ??
        txObj.feedPeriod?.recoveryYear ??
        null;
      const recoveryMonth =
        recoveryPeriod?.month ??
        txObj.feedPeriod?.recoveryMonth ??
        null;
      const recoveryLabel =
        recoveryPeriod?.label ||
        formatSettlementPeriodLabel(recoveryYear, recoveryMonth);
      const items = Array.isArray(snapshot.items) && snapshot.items.length
        ? snapshot.items
        : [{
            productName: txObj.productName || 'Feed',
            quantity: txObj.quantity || 0,
            unit: txObj.unit || '',
            unitPrice:
              Number(txObj.quantity || 0) > 0
                ? Number(txObj.cost || 0) / Number(txObj.quantity || 0)
                : 0,
            lineTotal: Number(txObj.cost || 0),
          }];
      const receipt = formatFeedReceipt({
        cooperativeName: snapshot.cooperativeName || cooperativeDoc?.name || 'COOPERATIVE',
        receiptNumber: snapshot.receiptNumber || txObj.receipt_num,
        farmerName: snapshot.farmerName || farmerDoc.name || '',
        farmerCode:
          snapshot.farmerCode || farmerDoc.farmer_code || farmerDoc.code || '',
        items,
        total: snapshot.total != null ? snapshot.total : txObj.cost,
        walletBalance:
          snapshot.walletBalance != null
            ? snapshot.walletBalance
            : (txObj.wallet_balance_after != null ? txObj.wallet_balance_after : 0),
        paymentMethod: txObj.paymentMethod || snapshot.paymentMethod || 'balance',
        collectedBy: snapshot.collectedBy || txObj.collectedBy,
        issuedAt:
          snapshot.issuedAt ||
          txObj.timestamp_server ||
          txObj.timestamp_local ||
          txObj.createdAt,
        transactionReference:
          snapshot.transactionReference || txObj.purchaseId || txObj._id,
        feedAccountingModel: accountingModel,
        recoveryYear,
        recoveryMonth,
        recoveryPeriodLabel: recoveryLabel,
        outstandingFeedDebt:
          snapshot.outstandingFeedDebt != null
            ? snapshot.outstandingFeedDebt
            : (isDeferred ? txObj.cost : 0),
      });
      recipient = farmerDoc.phone;
      message = receipt.sms;
      idempotencyKey = idempotencyKey || `feed_purchase:${txId}`;
      metadata = metadata || {
        transactionId: String(txId),
        receiptNumber: txObj.receipt_num,
        purchaseId: txObj.purchaseId ? String(txObj.purchaseId) : null,
        totalCost: Number(txObj.cost || 0),
        feedAccountingModel: accountingModel,
        recoveryPeriod,
      };
      farmerId = txObj.farmer_id;
    }

    const smsResult = await smsService.sendSMS({
      to: recipient,
      message,
      from: process.env.CELCOM_SENDER_ID || 'JOMUGITAGRI',
      type: 'feed_purchase',
      cooperativeId: txObj.cooperativeId,
      farmerId,
      priority: 70,
      idempotencyKey,
      metadata,
    });

    if (smsResult?.queued) {
      const jobId = smsResult.jobId ? String(smsResult.jobId) : null;
      if (intent) {
        await updateMilkSmsIntent(txId, {
          status: 'queued',
          job_id: jobId,
          queued_at: new Date().toISOString(),
          last_error: null,
        });
      }
      return {
        status: 'queued',
        jobId,
        duplicate: !!smsResult.duplicate,
      };
    }
    if (intent) await updateMilkSmsIntent(txId, { status: 'not_requested' });
    return { status: 'not_requested' };
  } catch (smsError) {
    if (smsError.code === 'SMS_DISABLED') {
      if (intent) await updateMilkSmsIntent(txId, { status: 'disabled' });
      return { status: 'disabled' };
    }
    if (intent) {
      await updateMilkSmsIntent(txId, {
        last_error: smsError.message || 'SMS queue failed',
        last_attempt_at: new Date().toISOString(),
      });
    }
    logger.error('Feed SMS failed after committed sync transaction', {
      transactionId: txId,
      error: smsError.message,
    });
    return { status: 'unknown' };
  }
};

const attachSmsStatusToSyncResults = async (results = []) => {
  for (const result of results) {
    if (result?.status === 'success' && result.data?.type === 'milk') {
      const sms = await queueMilkReceiptSmsForTransaction(result.data, {
        allowLegacySend: true,
      });
      result.smsQueueStatus = sms.status;
      if (sms.jobId) result.smsJobId = sms.jobId;
    } else if (result?.status === 'success' && result.data?.type === 'feed') {
      // Only queue from a persisted pending intent. Legacy feed rows without
      // intent metadata must not fabricate a deferred-debt receipt SMS.
      const sms = await queueFeedReceiptSmsForTransaction(result.data, {
        allowLegacySend: false,
      });
      result.smsQueueStatus = sms.status;
      if (sms.jobId) result.smsJobId = sms.jobId;
    } else if (result?.status === 'duplicate') {
      const intent = result.data?.sms_receipt_intent;
      if (result.data?.type === 'milk' && intent?.status === 'pending') {
        const sms = await queueMilkReceiptSmsForTransaction(result.data, {
          allowLegacySend: false,
        });
        result.smsQueueStatus = sms.status;
        if (sms.jobId) result.smsJobId = sms.jobId;
      } else if (result.data?.type === 'feed' && intent?.status === 'pending') {
        const sms = await queueFeedReceiptSmsForTransaction(result.data, {
          allowLegacySend: false,
        });
        result.smsQueueStatus = sms.status;
        if (sms.jobId) result.smsJobId = sms.jobId;
      } else {
        result.smsQueueStatus = 'not_duplicated';
      }
    } else if (result?.status === 'success') {
      result.smsQueueStatus = 'not_requested';
    }
  }
  return results;
};

// ── Sync offline ────────────────────────────────────────
// Canonical path: apply the same validation, ledger and inventory rules as the
// /api/sync/batch endpoint while preserving the /api/pos/sync response shape.
const syncOfflineTransactions = async (transactions, cooperativeId, context = {}) => {
  if (!cooperativeId) throw new Error('cooperativeId is required for sync');
  if (!Array.isArray(transactions) || transactions.length === 0) {
    throw new Error('No transactions to sync');
  }

  const { reconcileDeltas } = require('./syncService');

  try {
    const result = await runWalletTransaction(async (session) => (
      reconcileDeltas(transactions, cooperativeId, session, context)
    ), { maxAttempts: 3 });
    await attachSmsStatusToSyncResults(result.results);

    const synced = result.results.filter((r) => r.status === 'success').length;
    const duplicates = result.results.filter((r) => r.status === 'duplicate').length;

    return {
      success: result.conflicts.length === 0,
      synced,
      duplicates,
      failed: result.conflicts.length,
      results: result.results,
      conflicts: result.conflicts,
    };
  } catch (error) {
    logger.error('Offline sync failed', { cooperativeId, error: error.message });
    throw error;
  }
};

// ── Get farmer history ──────────────────────────────────
const LEDGER_EVENT_LABELS = {
  MILK_CREDIT: 'Milk credit',
  FEED_DEBIT: 'Feed deduction',
  FEED_CASH_SALE: 'Feed cash sale',
  PAYMENT: 'Payment',
  SETTLEMENT: 'Settlement paid',
  SETTLEMENT_DEBIT: 'Settlement deduction',
  MANUAL_ADJUSTMENT: 'Manual adjustment',
  BONUS: 'Bonus',
  PENALTY: 'Penalty',
  LOAN: 'Loan',
  INTEREST: 'Interest',
  REVERSAL: 'Reversal',
};

/**
 * Farmer history — money from Ledger; litres from milk transactions.
 * Signature (backward compatible):
 *   getFarmerHistory(farmer_code, limit, cooperativeId)
 *   getFarmerHistory(farmer_code, { limit, startDate, endDate, cooperativeId })
 */
const getFarmerHistory = async (farmerIdentifier, limitOrOptions = 50, cooperativeId) => {
  try {
    let limit = 50;
    let offset = 0;
    let startDate = null;
    let endDate = null;
    let byId = false;

    if (typeof limitOrOptions === 'object' && limitOrOptions !== null) {
      limit = parseInt(limitOrOptions.limit, 10) || 100;
      offset = Math.max(0, parseInt(limitOrOptions.offset, 10) || 0);
      startDate = limitOrOptions.startDate || null;
      endDate = limitOrOptions.endDate || null;
      cooperativeId = limitOrOptions.cooperativeId || cooperativeId;
      byId = limitOrOptions.byId === true;
    } else {
      limit = parseInt(limitOrOptions, 10) || 50;
    }
    limit = Math.min(Math.max(limit, 1), 500);

    if (!cooperativeId) throw new Error('Cooperative ID is required for farmer history');
    const farmerQuery = byId
      ? { _id: farmerIdentifier }
      : { farmer_code: farmerIdentifier };
    const farmer = await Farmer.findOne(farmerQuery);
    if (!farmer) throw new Error('Farmer not found');

    const farmerCoop = farmer.cooperativeId.toString();
    const providedCoop = cooperativeId.toString();
    if (farmerCoop !== providedCoop) {
      throw new Error('Unauthorized: Farmer does not belong to your cooperative');
    }

    const farmerId = farmer._id;
    const coopId = farmerCoop;
    const coopOid = new mongoose.Types.ObjectId(coopId);

    // Feed recovery subledger rows are the sole source of deferred feed debt.
    let feedAllocations = [];
    try {
      const allocationQuery = FeedRecoveryAllocation.find({
        cooperativeId: coopOid,
        farmerId,
      }).sort({ year: 1, month: 1, createdAt: 1 });
      const resolved = typeof allocationQuery?.lean === 'function'
        ? await allocationQuery.lean()
        : await allocationQuery;
      feedAllocations = Array.isArray(resolved) ? resolved : [];
    } catch (allocationError) {
      logger.warn('Feed recovery allocations unavailable for farmer history', {
        error: allocationError.message,
      });
      feedAllocations = [];
    }
    const feedDebtSummary = summarizeFeedAllocations(feedAllocations);
    const allocationsByTransaction = new Map();
    for (const allocation of feedAllocations) {
      if (!allocation?.transactionId) continue;
      const key = String(allocation.transactionId);
      if (!allocationsByTransaction.has(key)) allocationsByTransaction.set(key, []);
      allocationsByTransaction.get(key).push(allocation);
    }

    // Month boundaries (Africa/Nairobi)
    const { getCurrentMonthBoundaries, getCumulativeMilkForMonth } = require('./cumulativeMilkService');
    const monthBounds = getCurrentMonthBoundaries(new Date());

    const buildTsFilter = (from, to) => {
      if (!from && !to) return {};
      const f = {};
      if (from) {
        const s = new Date(from);
        s.setHours(0, 0, 0, 0);
        f.$gte = s;
      }
      if (to) {
        const e = new Date(to);
        e.setHours(23, 59, 59, 999);
        f.$lte = e;
      }
      return { timestamp: f };
    };

    const periodTs = buildTsFilter(startDate, endDate);
    const monthTs = buildTsFilter(monthBounds.startDate, monthBounds.endDate);

    // ─── 1. Lifetime financial summary from Ledger ─────────────
    const ledgerSummary = await Ledger.aggregate([
      {
        $match: {
          cooperativeId: coopOid,
          farmerId: farmerId,
          type: { $in: WALLET_TYPES },
        },
      },
      {
        $group: {
          _id: null,
          milkIncome: {
            $sum: { $cond: [{ $eq: ['$type', 'MILK_CREDIT'] }, '$amount', 0] },
          },
          feedCost: {
            $sum: { $cond: [{ $eq: ['$type', 'FEED_DEBIT'] }, { $abs: '$amount' }, 0] },
          },
          settlementDeductions: {
            $sum: {
              $cond: [
                { $in: ['$type', ['SETTLEMENT_DEBIT', 'SETTLEMENT']] },
                { $abs: '$amount' },
                0,
              ],
            },
          },
          bonuses: {
            $sum: { $cond: [{ $eq: ['$type', 'BONUS'] }, '$amount', 0] },
          },
          penalties: {
            $sum: { $cond: [{ $eq: ['$type', 'PENALTY'] }, { $abs: '$amount' }, 0] },
          },
          loans: {
            $sum: { $cond: [{ $eq: ['$type', 'LOAN'] }, { $abs: '$amount' }, 0] },
          },
          interest: {
            $sum: { $cond: [{ $eq: ['$type', 'INTEREST'] }, { $abs: '$amount' }, 0] },
          },
          manualAdjustments: {
            $sum: { $cond: [{ $eq: ['$type', 'MANUAL_ADJUSTMENT'] }, '$amount', 0] },
          },
        },
      },
    ]);

    const summary = ledgerSummary[0] || {
      milkIncome: 0,
      feedCost: 0,
      settlementDeductions: 0,
      bonuses: 0,
      penalties: 0,
      loans: 0,
      interest: 0,
      manualAdjustments: 0,
    };

    // Real deductions only (NOT settlements / payouts)
    const lifetimeDeductions =
      (summary.penalties || 0) +
      (summary.loans || 0) +
      (summary.interest || 0) +
      (summary.manualAdjustments < 0 ? Math.abs(summary.manualAdjustments) : 0);
    const lifetimeSettlements = summary.settlementDeductions || 0;

    // ─── 2. This-month money from Ledger ───────────────────────
    // Deductions = LOAN / INTEREST / PENALTY / MANUAL_ADJUSTMENT only
    // Settlements = SETTLEMENT / SETTLEMENT_DEBIT (payouts — not deductions)
    // Feed = FEED_DEBIT (shown separately)
    const monthLedgerSummary = await Ledger.aggregate([
      {
        $match: {
          cooperativeId: coopOid,
          farmerId: farmerId,
          type: { $in: WALLET_TYPES },
          ...monthTs,
        },
      },
      {
        $group: {
          _id: null,
          milkIncome: {
            $sum: { $cond: [{ $eq: ['$type', 'MILK_CREDIT'] }, '$amount', 0] },
          },
          feedCost: {
            $sum: { $cond: [{ $eq: ['$type', 'FEED_DEBIT'] }, { $abs: '$amount' }, 0] },
          },
          deductions: {
            $sum: {
              $cond: [
                {
                  $in: ['$type', ['LOAN', 'INTEREST', 'PENALTY', 'MANUAL_ADJUSTMENT']],
                },
                { $abs: '$amount' },
                0,
              ],
            },
          },
          settlements: {
            $sum: {
              $cond: [
                { $in: ['$type', ['SETTLEMENT', 'SETTLEMENT_DEBIT']] },
                { $abs: '$amount' },
                0,
              ],
            },
          },
          bonuses: {
            $sum: { $cond: [{ $eq: ['$type', 'BONUS'] }, '$amount', 0] },
          },
        },
      },
    ]);
    const monthMoney = monthLedgerSummary[0] || {
      milkIncome: 0,
      feedCost: 0,
      deductions: 0,
      settlements: 0,
      bonuses: 0,
    };

    // ─── 3. Current balance (latest ledger) ────────────────────
    const lastLedger = await Ledger.findOne({
      cooperativeId: coopId,
      farmerId: farmerId,
      type: { $in: WALLET_TYPES },
    })
      .sort({ postingSeq: -1, timestamp: -1, _id: -1 })
      .lean();

    const currentBalance = lastLedger ? lastLedger.runningBalance : 0;
    let status = 'SETTLED';
    if (currentBalance > 0) status = 'PAYABLE';
    else if (currentBalance < 0) status = 'OWES_COOPERATIVE';

    // ─── 4. Lifetime litres from milk transactions ─────────────
    const operationalStats = await Transaction.aggregate([
      {
        $match: {
          farmer_id: farmerId,
          cooperativeId: coopOid,
        },
      },
      {
        $facet: {
          milk: [
            { $match: { type: 'milk' } },
            {
              $group: {
                _id: null,
                totalLitres: { $sum: '$litres' },
                count: { $sum: 1 },
                avgLitres: { $avg: '$litres' },
                firstDelivery: { $min: '$timestamp_server' },
                lastDelivery: { $max: '$timestamp_server' },
              },
            },
          ],
          feed: [
            { $match: { type: 'feed' } },
            {
              $group: {
                _id: null,
                totalQuantity: { $sum: '$quantity' },
                count: { $sum: 1 },
                totalCost: { $sum: '$cost' },
              },
            },
          ],
          monthFeed: [
            {
              $match: {
                type: 'feed',
                collectionDate: {
                  $gte: monthBounds.startDate,
                  $lte: monthBounds.endDate,
                },
              },
            },
            {
              $group: {
                _id: null,
                totalQuantity: { $sum: '$quantity' },
                count: { $sum: 1 },
                totalCost: { $sum: '$cost' },
                deferredCost: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$paymentMethod', 'balance'] },
                          { $eq: ['$feedAccountingModel', FEED_ACCOUNTING_MODELS.DEFERRED_DEBT] },
                        ],
                      },
                      { $ifNull: ['$cost', 0] },
                      0,
                    ],
                  },
                },
              },
            },
          ],
          all: [{ $count: 'total' }],
        },
      },
    ]);

    const stats = operationalStats[0] || {};
    const milkStats = stats.milk?.[0] || {
      totalLitres: 0,
      count: 0,
      avgLitres: 0,
      firstDelivery: null,
      lastDelivery: null,
    };
    const feedStats = stats.feed?.[0] || {
      totalQuantity: 0,
      count: 0,
      totalCost: 0,
    };
    const monthFeedStats = stats.monthFeed?.[0] || {
      totalQuantity: 0,
      count: 0,
      totalCost: 0,
      deferredCost: 0,
    };
    const totalTransactions = stats.all?.[0]?.total || 0;

    // ─── 5. This-month cumulative litres ────────────────────────
    let monthLitres = 0;
    try {
      const cum = await getCumulativeMilkForMonth(farmerId, coopId, new Date(), null);
      monthLitres = Number(cum.litres || 0);
    } catch (err) {
      logger.warn('Month cumulative milk failed, falling back', { error: err.message });
      const m = await Transaction.aggregate([
        {
          $match: {
            farmer_id: farmerId,
            cooperativeId: coopOid,
            type: 'milk',
            collectionDate: {
              $gte: monthBounds.startDate,
              $lte: monthBounds.endDate,
            },
          },
        },
        { $group: { _id: null, litres: { $sum: '$litres' } } },
      ]);
      monthLitres = m[0]?.litres || 0;
    }

    // ─── 6. Period litres (when date filter applied) ───────────
    let periodLitres = null;
    if (startDate || endDate) {
      const milkMatch = {
        farmer_id: farmerId,
        cooperativeId: coopOid,
        type: 'milk',
      };
      milkMatch.collectionDate = {};
      if (startDate) milkMatch.collectionDate.$gte = String(startDate).slice(0, 10);
      if (endDate) milkMatch.collectionDate.$lte = String(endDate).slice(0, 10);
      const pl = await Transaction.aggregate([
        { $match: milkMatch },
        { $group: { _id: null, litres: { $sum: '$litres' }, deliveries: { $sum: 1 } } },
      ]);
      periodLitres = pl[0]?.litres || 0;
    }

    // ─── 7. Opening balance ────────────────────────────────────
    const firstLedger = await Ledger.findOne({
      cooperativeId: coopId,
      farmerId: farmerId,
      type: { $in: WALLET_TYPES },
    })
      .sort({ postingSeq: 1, timestamp: 1, _id: 1 })
      .lean();
    const openingBalance = firstLedger
      ? firstLedger.runningBalance - firstLedger.amount
      : 0;

    // ─── 8. Ledger history (PRIMARY money list, optional date filter) ──
    const ledgerQuery = {
      cooperativeId: coopOid,
      farmerId: farmerId,
      type: { $in: WALLET_TYPES },
      ...periodTs,
    };

    const ledgerHistory = await Ledger.find(ledgerQuery)
      .sort({ postingSeq: -1, timestamp: -1, _id: -1 })
      .limit(limit)
      .lean();

    const formattedLedgerHistory = ledgerHistory.map((entry) => ({
      id: entry._id,
      date: entry.timestamp,
      type: entry.type,
      label: LEDGER_EVENT_LABELS[entry.type] || entry.type,
      amount: entry.amount,
      balanceAfter: entry.runningBalance,
      description: entry.description || '',
      reference: entry.reference || '',
      isCredit: entry.amount > 0,
    }));

    // Period money totals for filter
    const periodAgg = await Ledger.aggregate([
      { $match: ledgerQuery },
      {
        $group: {
          _id: null,
          milkIncome: {
            $sum: { $cond: [{ $eq: ['$type', 'MILK_CREDIT'] }, '$amount', 0] },
          },
          credits: {
            $sum: { $cond: [{ $gt: ['$amount', 0] }, '$amount', 0] },
          },
          debits: {
            $sum: { $cond: [{ $lt: ['$amount', 0] }, { $abs: '$amount' }, 0] },
          },
        },
      },
    ]);
    const periodMoney = periodAgg[0] || { milkIncome: 0, credits: 0, debits: 0 };

    // ─── 9. Optional operational transactions (secondary; not primary UI) ──
    const txMatch = {
      farmer_id: farmerId,
      cooperativeId: coopOid,
    };
    if (startDate || endDate) {
      txMatch.collectionDate = {};
      if (startDate) txMatch.collectionDate.$gte = String(startDate).slice(0, 10);
      if (endDate) txMatch.collectionDate.$lte = String(endDate).slice(0, 10);
    }
    const transactionCount = await Transaction.countDocuments(txMatch);
    const transactions = await Transaction.aggregate([
      { $match: txMatch },
      { $sort: { collectionDate: -1, timestamp_server: -1 } },
      { $skip: offset },
      { $limit: limit },
      {
        $lookup: {
          from: 'porters',
          localField: 'porter_id',
          foreignField: '_id',
          as: 'porterInfo',
        },
      },
      { $unwind: { path: '$porterInfo', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'users',
          localField: 'createdBy',
          foreignField: '_id',
          as: 'recordedByInfo',
        },
      },
      { $unwind: { path: '$recordedByInfo', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'inventories',
          localField: 'product_id',
          foreignField: '_id',
          as: 'productInfo',
        },
      },
      { $unwind: { path: '$productInfo', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          receipt: '$receipt_num',
          date: '$timestamp_server',
          timestampLocal: '$timestamp_local',
          timestampServer: '$timestamp_server',
          collectionDate: 1,
          collectionShift: 1,
          status: 1,
          type: '$type',
          litres: 1,
          quantity: 1,
          payout: 1,
          cost: 1,
          rate: 1,
          paymentMethod: 1,
          balanceAdjusted: 1,
          feedAccountingModel: 1,
          feedPeriod: 1,
          product_id: 1,
          productName: 1,
          productSnapshot: 1,
          unit: 1,
          category: 1,
          collectedBy: 1,
          purchaseId: 1,
          receiptSnapshot: 1,
          zone: 1,
          porterName: { $ifNull: ['$porterInfo.name', null] },
          porterId: '$porter_id',
          recordedByName: { $ifNull: ['$recordedByInfo.name', null] },
          recordedByEmail: { $ifNull: ['$recordedByInfo.email', null] },
          recordedByRole: { $ifNull: ['$recordedByInfo.role', null] },
          recordedById: '$createdBy',
          adminId: '$admin_id',
          device_id: 1,
          device_seq_num: 1,
          entryMethod: 1,
          idempotency_key: 1,
          qr_hash: 1,
          digital_signature: 1,
          clientRateSnapshot: 1,
          clientRateVersionId: 1,
          clientId: 1,
          rate_version_id: 1,
          createdAt: 1,
          updatedAt: 1,
          metadata: 1,
          returnRevision: 1,
          walletBalanceBefore: '$wallet_balance_before',
          walletBalanceAfter: '$wallet_balance_after',
          productInfoName: { $ifNull: ['$productInfo.name', null] },
          productInfoUnit: { $ifNull: ['$productInfo.unit', null] },
          productInfoCategory: { $ifNull: ['$productInfo.category', null] },
        },
      },
    ]);

    const cleanTransactions = transactions.map((tx) => {
      const id = tx._id?.toString();
      const isMilk = tx.type === 'milk';
      const isFeed = tx.type === 'feed';
      const txAllocations = allocationsByTransaction.get(id) || [];
      const txDebtSummary = summarizeFeedAllocations(txAllocations);
      const accountingModel = isFeed
        ? (tx.feedAccountingModel === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT
            ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT
            : (tx.paymentMethod === 'cash'
                ? FEED_ACCOUNTING_MODELS.CASH_SALE
                : FEED_ACCOUNTING_MODELS.LEGACY_WALLET_DEBIT))
        : null;
      const deferredDebt = accountingModel === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT;
      const quantity = Number(tx.quantity) || 0;
      const cost = Number(tx.cost) || 0;
      const productName = tx.productName || tx.productSnapshot?.productName || tx.productInfoName || null;
      const unit = tx.unit || tx.productSnapshot?.unit || tx.productInfoUnit || null;
      const category = tx.category || tx.productSnapshot?.category || tx.productInfoCategory || null;
      const unitPrice = isFeed
        ? (tx.receiptSnapshot?.items?.length === 1 && tx.receiptSnapshot.items[0]?.unitPrice != null
            ? Number(tx.receiptSnapshot.items[0].unitPrice)
            : (quantity > 0 ? round2(cost / quantity) : null))
        : null;
      const cleaner = {
        id,
        transactionId: id,
        receipt: tx.receipt || '',
        receiptNum: tx.receipt || '',
        date: tx.date,
        timestamp: tx.date,
        recordedAt: tx.date,
        timestampLocal: tx.timestampLocal || null,
        timestampServer: tx.timestampServer || null,
        collectionDate: tx.collectionDate || null,
        collectionShift: tx.collectionShift || null,
        status: tx.status || 'completed',
        type: tx.type,
        event: isMilk ? 'Milk Delivery' : 'Feed Purchase',
        litres: tx.litres || 0,
        quantity,
        amount: isMilk ? tx.payout || 0 : cost,
        payout: tx.payout || 0,
        cost,
        rate: tx.rate ?? tx.receiptSnapshot?.rate ?? null,
        paymentMethod: tx.paymentMethod || 'balance',
        balanceAdjusted: tx.balanceAdjusted === true,
        walletBalanceBefore: tx.walletBalanceBefore ?? null,
        walletBalanceAfter: tx.walletBalanceAfter ?? null,
        zone: tx.zone || '',
        porterId: tx.porterId || null,
        porterName: tx.porterName || null,
        porter: tx.porterName || null,
        collectedBy: isMilk
          ? (tx.porterName || tx.collectedBy || null)
          : (tx.collectedBy || null),
        collectedByRole: isMilk
          ? (tx.porterName ? 'Porter' : (tx.collectedBy ? 'Collector' : null))
          : (tx.collectedBy ? 'Feed recipient' : null),
        recordedBy: tx.recordedByName || null,
        recordedByEmail: tx.recordedByEmail || null,
        recordedByRole: tx.recordedByRole || null,
        recordedById: tx.recordedById ? String(tx.recordedById) : null,
        adminId: tx.adminId ? String(tx.adminId) : null,
        deviceId: tx.device_id || null,
        device_id: tx.device_id || null,
        deviceSeqNum: tx.device_seq_num ?? null,
        entryMethod: tx.entryMethod || null,
        idempotencyKey: tx.idempotency_key || null,
        qrHash: tx.qr_hash || null,
        hasDigitalSignature: Boolean(tx.digital_signature),
        clientRateSnapshot: tx.clientRateSnapshot ?? null,
        clientRateVersionId: tx.clientRateVersionId || null,
        clientId: tx.clientId || null,
        rateVersionId: tx.rate_version_id ? String(tx.rate_version_id) : null,
        createdAt: tx.createdAt || null,
        updatedAt: tx.updatedAt || null,
        corrected: Boolean(tx.metadata?.correctedAt),
        correctionCount: Array.isArray(tx.metadata?.corrections)
          ? tx.metadata.corrections.length
          : 0,
      };
      if (isMilk) {
        return cleaner;
      }
      if (isFeed) {
        const item = {
          transactionId: id,
          productId: tx.product_id ? String(tx.product_id) : null,
          productName,
          category,
          quantity,
          unit,
          unitPrice,
          lineTotal: cost,
        };
        const debt = {
          accountingModel,
          walletDebited: accountingModel === FEED_ACCOUNTING_MODELS.LEGACY_WALLET_DEBIT,
          walletUnchanged: accountingModel !== FEED_ACCOUNTING_MODELS.LEGACY_WALLET_DEBIT,
          outstandingAmount: deferredDebt ? txDebtSummary.deferredOutstandingAmount : 0,
          allocatedAmount: deferredDebt ? txDebtSummary.deferredAllocatedAmount : txDebtSummary.legacyAllocatedAmount,
          recoveredAmount: deferredDebt ? txDebtSummary.deferredRecoveredAmount : txDebtSummary.legacyRecoveredAmount,
          reversedAmount: deferredDebt ? txDebtSummary.deferredReversedAmount : txDebtSummary.reversedAmount,
          outstandingFeedDebt: deferredDebt ? txDebtSummary.outstandingAmount : 0,
          recoveryPeriod: txDebtSummary.recoveryPeriod,
          nextRecoveryPeriod: txDebtSummary.nextRecoveryPeriod,
          recoveryPeriods: txDebtSummary.recoveryPeriods,
          allocations: txDebtSummary.allocations,
        };
        return {
          ...cleaner,
          purchaseId: tx.purchaseId ? String(tx.purchaseId) : null,
          feedAccountingModel: accountingModel,
          deferredDebt,
          feedPeriod: tx.feedPeriod || null,
          businessDate: tx.feedPeriod?.businessDate || tx.collectionDate || null,
          productId: item.productId,
          productName,
          unit,
          category,
          unitPrice,
          lineTotal: cost,
          item,
          feedItem: item,
          outstandingFeedDebt: deferredDebt ? txDebtSummary.outstandingAmount : 0,
          debt,
          recoveryPeriod: txDebtSummary.recoveryPeriod,
          allocations: txDebtSummary.allocations,
        };
      }
      return cleaner;
    });

    // Group feed sale lines into purchases so items, quantities, prices,
    // totals, issuer/recorder and debt/recovery are readable as one event.
    const feedPurchaseMap = new Map();
    for (const tx of cleanTransactions) {
      if (tx.type !== 'feed') continue;
      const key = tx.purchaseId || tx.receiptNum || tx.id;
      if (!feedPurchaseMap.has(key)) {
        feedPurchaseMap.set(key, {
          id: key,
          purchaseId: tx.purchaseId || null,
          receiptNumber: tx.receiptNum || null,
          transactionIds: [],
          businessDate: tx.businessDate || tx.collectionDate || null,
          collectionDate: tx.collectionDate || null,
          collectionShift: tx.collectionShift || null,
          postedAt: tx.timestampServer || tx.createdAt || tx.date || null,
          feedPeriod: tx.feedPeriod || null,
          paymentMethod: tx.paymentMethod,
          feedAccountingModel: tx.feedAccountingModel,
          walletUnchanged: tx.debt?.walletUnchanged !== false,
          status: tx.status,
          items: [],
          totalAmount: 0,
          totalQuantity: 0,
          collectedBy: tx.collectedBy || null,
          collectedByRole: tx.collectedByRole || null,
          recordedBy: tx.recordedBy || null,
          recordedByRole: tx.recordedByRole || null,
          recordedById: tx.recordedById || null,
          deviceId: tx.deviceId || null,
          deviceSeqNum: tx.deviceSeqNum ?? null,
          entryMethod: tx.entryMethod || null,
          idempotencyKey: tx.idempotencyKey || null,
          timestampLocal: tx.timestampLocal || null,
          timestampServer: tx.timestampServer || null,
          createdAt: tx.createdAt || null,
          rawAllocations: [],
        });
      }
      const group = feedPurchaseMap.get(key);
      group.transactionIds.push(tx.id);
      group.items.push(tx.item);
      group.totalAmount = round2(group.totalAmount + (Number(tx.cost) || 0));
      group.totalQuantity = round2(group.totalQuantity + (Number(tx.quantity) || 0));
      if (!group.collectedBy && tx.collectedBy) group.collectedBy = tx.collectedBy;
      if (!group.collectedByRole && tx.collectedByRole) group.collectedByRole = tx.collectedByRole;
      if (!group.recordedBy && tx.recordedBy) {
        group.recordedBy = tx.recordedBy;
        group.recordedByRole = tx.recordedByRole;
        group.recordedById = tx.recordedById;
      }
      if (!group.deviceId && tx.deviceId) group.deviceId = tx.deviceId;
      if (group.deviceSeqNum == null && tx.deviceSeqNum != null) group.deviceSeqNum = tx.deviceSeqNum;
      if (!group.entryMethod && tx.entryMethod) group.entryMethod = tx.entryMethod;
      if (!group.idempotencyKey && tx.idempotencyKey) group.idempotencyKey = tx.idempotencyKey;
      if (!group.timestampLocal && tx.timestampLocal) group.timestampLocal = tx.timestampLocal;
      if (!group.timestampServer && tx.timestampServer) group.timestampServer = tx.timestampServer;
      if (!group.createdAt && tx.createdAt) group.createdAt = tx.createdAt;
      group.rawAllocations.push(...(allocationsByTransaction.get(tx.id) || []));
    }
    const feedPurchases = [...feedPurchaseMap.values()].map((group) => {
      const summaryForPurchase = summarizeFeedAllocations(group.rawAllocations);
      const deferred = group.feedAccountingModel === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT;
      const { rawAllocations, ...rest } = group;
      return {
        ...rest,
        debt: {
          accountingModel: group.feedAccountingModel,
          walletDebited: group.feedAccountingModel === FEED_ACCOUNTING_MODELS.LEGACY_WALLET_DEBIT,
          walletUnchanged: group.feedAccountingModel !== FEED_ACCOUNTING_MODELS.LEGACY_WALLET_DEBIT,
          outstandingAmount: deferred ? summaryForPurchase.deferredOutstandingAmount : 0,
          allocatedAmount: deferred
            ? summaryForPurchase.deferredAllocatedAmount
            : summaryForPurchase.legacyAllocatedAmount,
          recoveredAmount: deferred
            ? summaryForPurchase.deferredRecoveredAmount
            : summaryForPurchase.legacyRecoveredAmount,
          reversedAmount: deferred
            ? summaryForPurchase.deferredReversedAmount
            : summaryForPurchase.reversedAmount,
          outstandingFeedDebt: deferred ? summaryForPurchase.outstandingAmount : 0,
          recoveryPeriod: summaryForPurchase.recoveryPeriod,
          nextRecoveryPeriod: summaryForPurchase.nextRecoveryPeriod,
          recoveryPeriods: summaryForPurchase.recoveryPeriods,
          allocations: summaryForPurchase.allocations,
        },
        outstandingFeedDebt: deferred ? summaryForPurchase.outstandingAmount : 0,
        recoveryPeriod: summaryForPurchase.recoveryPeriod,
      };
    });

    const milkCollections = cleanTransactions.filter((tx) => tx.type === 'milk');
    const auditEntries = cleanTransactions.map((tx) => ({
      transactionId: tx.id,
      receiptNumber: tx.receiptNum,
      type: tx.type,
      status: tx.status,
      collectionDate: tx.collectionDate,
      collectionShift: tx.collectionShift,
      recordedBy: tx.recordedBy,
      recordedById: tx.recordedById,
      recordedByRole: tx.recordedByRole,
      collectedBy: tx.collectedBy,
      deviceId: tx.deviceId,
      deviceSeqNum: tx.deviceSeqNum,
      entryMethod: tx.entryMethod,
      idempotencyKey: tx.idempotencyKey,
      hasQrHash: Boolean(tx.qrHash),
      hasDigitalSignature: tx.hasDigitalSignature,
      timestampLocal: tx.timestampLocal,
      timestampServer: tx.timestampServer,
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
      corrected: tx.corrected,
      correctionCount: tx.correctionCount,
    }));
    const auditRecorders = [...new Set(
      auditEntries
        .filter((entry) => entry.recordedBy)
        .map((entry) => `${entry.recordedBy}${entry.recordedByRole ? ` (${entry.recordedByRole})` : ''}`)
    )];
    const auditDevices = [...new Set(
      auditEntries
        .filter((entry) => entry.deviceId)
        .map((entry) => entry.deviceId)
    )];

    // Lifetime net position style: credits - feed - real deductions - settlements paid
    const netEarnings =
      summary.milkIncome +
      (summary.bonuses || 0) -
      summary.feedCost -
      lifetimeDeductions -
      lifetimeSettlements;

    // This-month operational net (before settlement payouts)
    const monthNet =
      (monthMoney.milkIncome || 0) +
      (monthMoney.bonuses || 0) -
      (monthMoney.feedCost || 0) -
      (monthMoney.deductions || 0);

    return {
      farmer: {
        id: farmer._id,
        name: farmer.name,
        code: farmer.farmer_code,
        phone: farmer.phone,
        branch: farmer.branch_id || 'main',
        isActive: farmer.isActive,
      },
      summary: {
        currentBalance,
        status,
        milkIncome: summary.milkIncome,
        feedCost: summary.feedCost,
        settlementDeductions: summary.settlementDeductions,
        bonuses: summary.bonuses,
        penalties: summary.penalties,
        loans: summary.loans,
        interest: summary.interest,
        manualAdjustments: summary.manualAdjustments,
        lifetimeDeductions,
        netEarnings,
        lifetimeLitres: milkStats.totalLitres,
        totalLitres: milkStats.totalLitres,
        deliveries: milkStats.count,
        transactionCount: milkStats.count,
        averageLitresPerDelivery: milkStats.avgLitres || 0,
        firstDelivery: milkStats.firstDelivery,
        lastDelivery: milkStats.lastDelivery,
        feedPurchases: feedStats.count,
        totalFeedQuantity: feedStats.totalQuantity,
        feedPurchaseTotal: round2(feedStats.totalCost || 0),
        feedWalletDebits: round2(summary.feedCost || 0),
        deferredFeedDebtOutstanding: feedDebtSummary.deferredOutstandingAmount,
        feedDebtAllocated: feedDebtSummary.deferredAllocatedAmount,
        feedDebtRecovered: feedDebtSummary.deferredRecoveredAmount,
        feedDebtReversed: feedDebtSummary.deferredReversedAmount,
        legacyFeedDebtAllocated: feedDebtSummary.legacyAllocatedAmount,
        legacyFeedDebtRecovered: feedDebtSummary.legacyRecoveredAmount,
        feedRecoveryPeriod: feedDebtSummary.recoveryPeriod,
        monthFeedPurchases: monthFeedStats.count || 0,
        monthFeedPurchaseTotal: round2(monthFeedStats.totalCost || 0),
        monthDeferredFeedDebt: round2(monthFeedStats.deferredCost || 0),
        monthFeedWalletDebits: round2(monthMoney.feedCost || 0),
        adjustments: {
          bonuses: summary.bonuses || 0,
          penalties: summary.penalties || 0,
          loans: summary.loans || 0,
          interest: summary.interest || 0,
          manualAdjustments: summary.manualAdjustments || 0,
        },
        payouts: {
          settlementDeductions: summary.settlementDeductions || 0,
          monthSettlements: monthMoney.settlements || 0,
          lifetimeSettlements,
        },
        totalTransactions,
        // this month
        monthMilkIncome: monthMoney.milkIncome || 0,
        monthFeedCost: monthMoney.feedCost || 0,
        monthDeductions: monthMoney.deductions || 0,
        monthSettlements: monthMoney.settlements || 0,
        monthBonuses: monthMoney.bonuses || 0,
        monthNet,
        lifetimeSettlements,
        monthLitres,
        monthYear: monthBounds.year,
        monthNumber: monthBounds.month,
        // period filter
        periodMilkIncome: periodMoney.milkIncome || 0,
        periodCredits: periodMoney.credits || 0,
        periodDebits: periodMoney.debits || 0,
        periodLitres,
      },
      period: {
        startDate: startDate || null,
        endDate: endDate || null,
        monthStart: monthBounds.startDate,
        monthEnd: monthBounds.endDate,
      },
      statement: {
        openingBalance,
        credits:
          summary.milkIncome +
          summary.bonuses +
          (summary.manualAdjustments > 0 ? summary.manualAdjustments : 0),
        debits:
          summary.feedCost +
          summary.settlementDeductions +
          summary.penalties +
          summary.loans +
          summary.interest +
          (summary.manualAdjustments < 0 ? Math.abs(summary.manualAdjustments) : 0),
        closingBalance: currentBalance,
      },
      // Primary money history (wallet-only; feed debt is never a ledger row).
      ledgerHistory: formattedLedgerHistory,
      wallet: {
        balance: currentBalance,
        status,
        openingBalance,
        statement: {
          openingBalance,
          credits:
            summary.milkIncome +
            summary.bonuses +
            (summary.manualAdjustments > 0 ? summary.manualAdjustments : 0),
          debits:
            summary.feedCost +
            summary.settlementDeductions +
            summary.penalties +
            summary.loans +
            summary.interest +
            (summary.manualAdjustments < 0 ? Math.abs(summary.manualAdjustments) : 0),
          closingBalance: currentBalance,
        },
        ledgerHistory: formattedLedgerHistory,
      },
      feedAccountingModelNote: 'Deferred feed debt is tracked in the feed allocation subledger and is separate from wallet ledger rows',
      feedDebt: {
        ...feedDebtSummary,
        outstandingAmount: feedDebtSummary.deferredOutstandingAmount,
        allocationCount: feedAllocations.length,
        note: 'Deferred feed debt is recovered in settlement and never added as an artificial wallet ledger row',
      },
      feedPurchases,
      milkCollections,
      audit: {
        generatedAt: new Date().toISOString(),
        period: {
          startDate: startDate || null,
          endDate: endDate || null,
        },
        transactionCount: cleanTransactions.length,
        feedPurchaseCount: feedPurchases.length,
        milkCollectionCount: milkCollections.length,
        recorders: auditRecorders,
        devices: auditDevices,
        entries: auditEntries,
      },
      // Secondary operational list used by the Android farmer history screen.
      transactions: cleanTransactions,
      pagination: {
        limit,
        offset,
        total: transactionCount,
        hasMore: offset + cleanTransactions.length < transactionCount,
      },
    };
  } catch (error) {
    logger.error('FarmerHistory failed', { error: error.message, farmerIdentifier, cooperativeId });
    return { error: error.message };
  }
};

module.exports = {
  recordMilkTransaction,
  syncOfflineTransactions,
  getFarmerHistory,
  getActiveRateVersion,
  generateReceiptNum,          // this now comes from the import
  generateServerSeqNum,
  checkDailyFraudLimit,
  queueMilkReceiptSmsForTransaction,
  queueFeedReceiptSmsForTransaction,
  attachSmsStatusToSyncResults,
};