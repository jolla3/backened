const mongoose = require('mongoose');
const { assertNotPurgedIdempotencyKey } = require('../utils/purgedTransactionGuard');
const crypto = require('crypto');
const Transaction = require('../models/transaction');
const Cooperative = require('../models/cooperative');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const RateVersion = require('../models/rateVersion');
const Ledger = require('../models/ledger');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { generateServerSeqNum, getActiveRateVersion } = require('../services/transactionService');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator'); // ← correct source
const receiptFormatter = require('../utils/receiptFormatter');
const smsService = require('./smsService');
const logger = require('../utils/logger');
const {
  getKenyaDateString,
  parseKenyaDate,
  isValidDateString
} = require('../utils/dateUtils');
const { getCumulativeMilk } = require('./cumulativeMilkService');
const { ensureCooperativeSmsDefaults } = require('./cooperativeSmsMigration');


// ─── Read functions ──────────────────────────────────────────

const getDailyTotal = async (cooperativeId, date = null) => {
  const cooperative = await Cooperative.findById(cooperativeId);
  if (!cooperative) throw new Error('Cooperative not found');

  const targetDate = date || getKenyaDateString();
  if (!isValidDateString(targetDate)) {
    throw new Error('Invalid date. Expected YYYY-MM-DD with a real date.');
  }

  const result = await Transaction.aggregate([
    { $match: {
      type: 'milk',
      status: 'completed',
      cooperativeId: cooperative._id,
      collectionDate: targetDate
    }},
    { $group: {
      _id: null,
      totalLitres: { $sum: '$litres' },
      totalPayout: { $sum: '$payout' },
      transactionCount: { $sum: 1 }
    }}
  ]);

  return result[0] || { totalLitres: 0, totalPayout: 0, transactionCount: 0 };
};

const getMonthlySummary = async (year, month, cooperativeId) => {
  const cooperative = await Cooperative.findById(cooperativeId);
  if (!cooperative) throw new Error('Cooperative not found');

  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new Error('Invalid year');
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error('Invalid month');
  }

  const startDate = `${year}-${String(month).padStart(2,'0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;

  const result = await Transaction.aggregate([
    { $match: {
      type: 'milk',
      status: 'completed',
      cooperativeId: cooperative._id,
      collectionDate: { $gte: startDate, $lte: endDate }
    }},
    { $group: {
      _id: '$collectionDate',
      totalLitres: { $sum: '$litres' },
      totalPayout: { $sum: '$payout' },
      transactionCount: { $sum: 1 }
    }},
    { $sort: { _id: 1 } }
  ]);

  return result.map(item => ({
    _id: item._id,
    totalLitres: item.totalLitres,
    totalPayout: item.totalPayout,
    transactionCount: item.transactionCount
  }));
};

// ─── Manual Milk Entry ──────────────────────────────────────

const addManualMilkEntry = async ({
  cooperativeId,
  farmerId,
  porterId,
  litres,
  collectionDate,
  collectionShift,
  zoneId,
  zone,
  createdBy,
}) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // ── 1. Validate inputs ──────────────────────────────────
    if (!cooperativeId) throw new Error('cooperativeId is required');
    if (!farmerId) throw new Error('farmerId is required');
    if (!porterId) throw new Error('porterId is required');
    if (!litres || isNaN(parseFloat(litres)) || parseFloat(litres) <= 0) {
      throw new Error('Valid litres value is required');
    }
    if (!collectionDate) throw new Error('collectionDate is required');
    if (!isValidDateString(collectionDate)) {
      throw new Error('Invalid collection date. Expected YYYY-MM-DD with a real date.');
    }
    if (!collectionShift || !['AM', 'PM'].includes(collectionShift)) {
      throw new Error('collectionShift must be AM or PM');
    }
    if (!createdBy) throw new Error('createdBy (user ID) is required');

    const litresNum = parseFloat(litres);
    const collectionDateTime = parseKenyaDate(collectionDate);

    // ── 2. Validate cooperative ────────────────────────────
    const cooperative = await Cooperative.findById(cooperativeId).session(session);
    if (!cooperative) throw new Error('Cooperative not found');

    // ── 3. Validate farmer ──────────────────────────────────
    const farmer = await Farmer.findOne({
      _id: farmerId,
      cooperativeId: cooperative._id,
      isActive: true,
    }).session(session);
    if (!farmer) throw new Error('Farmer not found or inactive');

    // ── 4. Validate porter ──────────────────────────────────
    const porter = await Porter.findOne({
      _id: porterId,
      cooperativeId: cooperative._id,
      isActive: true,
    }).session(session);
    if (!porter) throw new Error('Porter not found or inactive');

    // ── 5. Get active milk rate ─────────────────────────────
    const rateInfo = await getActiveRateVersion(
      cooperativeId,
      'milk',
      collectionDate
    );

    if (!rateInfo || !rateInfo.rate || rateInfo.rate <= 0) {
      throw new Error('Invalid milk rate');
    }

    const payout = parseFloat((litresNum * rateInfo.rate).toFixed(2));

    // ── 6. Generate receipt number (new coded format) ───────
    const receiptNum = await generateReceiptNum(cooperative.name);
    const serverSeqNum = await generateServerSeqNum(cooperativeId);

    // ── 7. Business idempotency key ─────────────────────────
    const idempotencyKey =
      `manual:${cooperativeId}:${farmerId}:${collectionDate}:${collectionShift}`;

    // ── 8. Duplicate check ──────────────────────────────────
    await assertNotPurgedIdempotencyKey(cooperative._id, idempotencyKey, session);
    const existing = await Transaction.findOne({
      idempotency_key: idempotencyKey,
      cooperativeId: cooperative._id,
    }).session(session);
    if (existing) {
      const error = new Error(
        `Milk already recorded for ${farmer.name} on ${collectionDate} (${collectionShift})`
      );
      error.code = 'DUPLICATE_MILK_ENTRY';
      error.statusCode = 409;
      throw error;
    }

    // ── 9. Create Transaction ───────────────────────────────
    const transactionData = {
      receipt_num: receiptNum,
      status: 'completed',
      server_seq_num: serverSeqNum,
      timestamp_local: collectionDateTime,
      timestamp_server: new Date(),
      type: 'milk',
      litres: litresNum,
      payout,
      farmer_id: farmer._id,
      porter_id: porter._id,
      rate_version_id: rateInfo.rate_version_id,
      cooperativeId: cooperative._id,
      zoneId: zoneId || null,
      zone: zone || '',
      collectionDate,
      collectionShift,
      createdBy,
      entryMethod: 'manual',
      idempotency_key: idempotencyKey,
    };

    let transaction;
    try {
      [transaction] = await Transaction.create([transactionData], { session });
    } catch (error) {
      if (error.code === 11000) {
        const dupError = new Error(
          `Milk already recorded for this farmer on ${collectionDate} (${collectionShift})`
        );
        dupError.code = 'DUPLICATE_MILK_ENTRY';
        dupError.statusCode = 409;
        throw dupError;
      }
      throw error;
    }

    // ── 10. Balance & Ledger ────────────────────────────────
    const previousBalance = farmer.currentBalance || 0;
    const newBalance = previousBalance + payout;

    const [ledgerEntry] = await Ledger.create([{
      cooperativeId: cooperative._id,
      farmerId: farmer._id,
      transactionId: transaction._id,
      type: 'MILK_CREDIT',
      amount: payout,
      runningBalance: newBalance,
      description: `Milk delivery ${receiptNum}`,
      reference: receiptNum,
      createdBy,
      metadata: {
        litres: litresNum,
        rate: rateInfo.rate,
        rate_version_id: rateInfo.rate_version_id,
        porter_id: porter._id,
        collectionShift,
        collectionDate,
      },
      timestamp: new Date(),
    }], { session });

    await updateFarmerBalance(farmer._id, newBalance, ledgerEntry._id, session);

    // ── 11. Porter totals ───────────────────────────────────
    await Porter.findByIdAndUpdate(
      porter._id,
      {
        $inc: {
          'totals.litresCollected': litresNum,
          'totals.transactionsCount': 1,
        },
      },
      { session }
    );

    // ── 12. Commit ──────────────────────────────────────────
    await session.commitTransaction();
    session.endSession();

    // ── 13. Receipt + SMS (outside transaction) ─────────────
    let receipt = null;
    if (farmer.phone) {
      try {
        const cumulative = await getCumulativeMilk({
          farmerId: farmer._id,
          cooperativeId: cooperative._id,
          asOfDate: collectionDate,
          asOfShift: collectionShift,
        });
        const cumulativeLitres = cumulative.litres;

        const receiptData = {
          cooperativeName: cooperative.name,
          receiptNumber: receiptNum,
          farmerName: farmer.name,
          farmerCode: farmer.farmer_code || farmer.code || 'N/A',
          litres: litresNum,
          payout,
          walletBalance: newBalance,
          cumulativeMilk: cumulativeLitres,
          collectionDate,
          collectionShift,
        };

        receipt = receiptFormatter.formatMilkReceipt(receiptData);

        logger.info('FINAL MILK SMS', {
          receiptNum,
          length: receipt.smsLength,
          message: receipt.sms,
          cumulativeMilk: cumulativeLitres,
          collectionDate,
          collectionShift,
        });

        await smsService.queueSMS({
          to: farmer.phone,
          message: receipt.sms,
          type: 'milk_receipt',
          cooperativeId: cooperative._id,
          farmerId: farmer._id,
          metadata: {
            receiptNumber: receiptNum,
            collectionDate,
            collectionShift,
            litres: litresNum,
            cumulativeMilk: cumulativeLitres,
            entryMethod: 'manual',
          },
        });

        logger.info('Manual milk receipt SMS queued', {
          phone: farmer.phone,
          receiptNum,
          cumulative: cumulativeLitres,
        });
      } catch (err) {
        logger.warn('Receipt generation or SMS queue failed (non-critical)', {
          farmerId: farmer._id,
          error: err.message,
        });
      }
    }

    logger.info('✅ Manual milk entry added', {
      transactionId: transaction._id,
      receiptNum,
      litres: litresNum,
      payout,
      farmer: farmer.name,
      porter: porter.name,
      createdBy,
      collectionShift,
      collectionDate,
    });

    return {
      success: true,
      transaction,
      receiptNum,
      payout,
      farmerName: farmer.name,
      porterName: porter.name,
      previousBalance,
      newBalance,
      ledgerEntry,
      receipt,
    };
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }
    session.endSession();

    if (error.code === 'DUPLICATE_MILK_ENTRY') {
      throw error;
    }

    logger.error('Manual milk entry failed', { error: error.message });
    throw error;
  }
};

/**
 * Atomically record several missed collection dates for one farmer. Each row
 * remains an independent collection transaction with its own historical rate,
 * receipt and ledger credit. The cumulative SMS job commits with the records.
 */
const addManualMilkEntryBatch = async ({
  cooperativeId, farmerId, porterId, entries, zoneId, zone, createdBy,
  deviceId = null, branchId = null,
}) => {
  if (!cooperativeId) throw new Error('cooperativeId is required');
  if (!farmerId) throw new Error('farmerId is required');
  if (!porterId) throw new Error('porterId is required');
  if (!createdBy) throw new Error('createdBy (user ID) is required');
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 62) {
    throw new Error('Provide between 1 and 62 daily collection entries');
  }

  const today = getKenyaDateString();
  const normalizedEntries = entries.map((entry, index) => {
    const collectionDate = String(entry?.collectionDate || '').trim();
    const collectionShift = String(entry?.collectionShift || '').toUpperCase();
    const rawLitres = Number(entry?.litres);
    if (!isValidDateString(collectionDate)) {
      throw new Error(`Entry ${index + 1}: invalid collection date (YYYY-MM-DD)`);
    }
    if (collectionDate > today) {
      throw new Error(`Entry ${index + 1}: collection date cannot be in the future`);
    }
    if (!['AM', 'PM'].includes(collectionShift)) {
      throw new Error(`Entry ${index + 1}: collection shift must be AM or PM`);
    }
    if (!Number.isFinite(rawLitres) || rawLitres <= 0) {
      throw new Error(`Entry ${index + 1}: litres must be greater than zero`);
    }
    const litres = Math.round((rawLitres + Number.EPSILON) * 100) / 100;
    if (litres < 0.01) throw new Error(`Entry ${index + 1}: litres must be at least 0.01`);
    return { collectionDate, collectionShift, litres };
  }).sort((a, b) => a.collectionDate.localeCompare(b.collectionDate)
    || a.collectionShift.localeCompare(b.collectionShift));

  const entryKeys = normalizedEntries.map((entry) => `${entry.collectionDate}:${entry.collectionShift}`);
  if (new Set(entryKeys).size !== entryKeys.length) {
    throw new Error('A collection date and shift may appear only once in a batch');
  }
  const firstDate = normalizedEntries[0].collectionDate;
  const lastDate = normalizedEntries[normalizedEntries.length - 1].collectionDate;
  const spanDays = (Date.parse(`${lastDate}T00:00:00.000Z`)
    - Date.parse(`${firstDate}T00:00:00.000Z`)) / 86400000;
  if (spanDays > 30) throw new Error('A missed-collection batch cannot span more than 31 calendar days');

  // Run the idempotent SMS defaults migration before opening a transaction.
  await ensureCooperativeSmsDefaults();

  const session = await mongoose.startSession();
  session.startTransaction();
  const batchId = crypto.randomUUID();

  try {
    const cooperative = await Cooperative.findById(cooperativeId).session(session);
    if (!cooperative) throw new Error('Cooperative not found');

    const farmer = await Farmer.findOne({
      _id: farmerId, cooperativeId: cooperative._id, isActive: true,
    }).session(session);
    if (!farmer) throw new Error('Farmer not found or inactive');

    const porter = await Porter.findOne({
      _id: porterId, cooperativeId: cooperative._id, isActive: true,
    }).session(session);
    if (!porter) throw new Error('Porter not found or inactive');

    const idempotencyKeys = normalizedEntries.map((entry) =>
      `manual:${cooperativeId}:${farmerId}:${entry.collectionDate}:${entry.collectionShift}`
    );
    for (const idempotencyKey of idempotencyKeys) {
      await assertNotPurgedIdempotencyKey(cooperative._id, idempotencyKey, session);
    }
    const existing = await Transaction.find({
      cooperativeId: cooperative._id,
      idempotency_key: { $in: idempotencyKeys },
    }).select('collectionDate collectionShift').session(session).lean();
    if (existing.length) {
      const duplicates = existing.map((entry) => `${entry.collectionDate} (${entry.collectionShift})`);
      const error = new Error(`Milk is already recorded for ${farmer.name}: ${duplicates.join(', ')}`);
      error.code = 'DUPLICATE_MILK_ENTRY';
      error.statusCode = 409;
      error.duplicates = duplicates;
      throw error;
    }

    let runningBalance = Number(farmer.currentBalance) || 0;
    const previousBalance = runningBalance;
    let totalLitres = 0;
    let totalPayout = 0;
    const createdEntries = [];
    const receiptNumbers = new Set();

    for (let index = 0; index < normalizedEntries.length; index += 1) {
      const entry = normalizedEntries[index];
      const rateInfo = await getActiveRateVersion(cooperativeId, 'milk', entry.collectionDate);
      if (!rateInfo || !Number(rateInfo.rate) || Number(rateInfo.rate) <= 0) {
        throw new Error(`No valid milk rate is configured for ${entry.collectionDate}`);
      }

      const payout = Math.round((entry.litres * Number(rateInfo.rate) + Number.EPSILON) * 100) / 100;
      let receiptNum = await generateReceiptNum(cooperative.name);
      while (receiptNumbers.has(receiptNum)) receiptNum = await generateReceiptNum(cooperative.name);
      receiptNumbers.add(receiptNum);
      const serverSeqNum = await generateServerSeqNum(cooperativeId);
      const collectionDateTime = parseKenyaDate(entry.collectionDate);
      const [transaction] = await Transaction.create([{
        receipt_num: receiptNum,
        status: 'completed',
        server_seq_num: serverSeqNum,
        timestamp_local: collectionDateTime,
        timestamp_server: new Date(),
        type: 'milk',
        litres: entry.litres,
        payout,
        farmer_id: farmer._id,
        porter_id: porter._id,
        device_id: deviceId || undefined,
        branch_id: branchId || undefined,
        rate_version_id: rateInfo.rate_version_id,
        cooperativeId: cooperative._id,
        zoneId: zoneId || farmer.zoneId || null,
        zone: zone || farmer.zoneName || farmer.zone || '',
        collectionDate: entry.collectionDate,
        collectionShift: entry.collectionShift,
        createdBy,
        entryMethod: 'manual',
        manualBatchId: batchId,
        manualBatchSize: normalizedEntries.length,
        idempotency_key: idempotencyKeys[index],
      }], { session });

      const nextBalance = Math.round((runningBalance + payout + Number.EPSILON) * 100) / 100;
      const [ledgerEntry] = await Ledger.create([{
        cooperativeId: cooperative._id,
        farmerId: farmer._id,
        transactionId: transaction._id,
        type: 'MILK_CREDIT',
        amount: payout,
        runningBalance: nextBalance,
        description: `Missed milk delivery ${receiptNum}`,
        reference: receiptNum,
        createdBy,
        metadata: {
          litres: entry.litres,
          rate: Number(rateInfo.rate),
          rate_version_id: rateInfo.rate_version_id,
          porter_id: porter._id,
          collectionShift: entry.collectionShift,
          collectionDate: entry.collectionDate,
          missedCollectionBatchId: batchId,
        },
        timestamp: new Date(),
      }], { session });

      const balanceUpdate = await updateFarmerBalance(
        farmer._id, nextBalance, ledgerEntry._id, session, { currentBalance: runningBalance }
      );
      if (!balanceUpdate) {
        const conflict = new Error('Farmer balance changed during this batch. No entries were saved; retry the submission.');
        conflict.code = 'FARMER_BALANCE_CONFLICT';
        conflict.statusCode = 409;
        throw conflict;
      }

      runningBalance = nextBalance;
      totalLitres = Math.round((totalLitres + entry.litres + Number.EPSILON) * 100) / 100;
      totalPayout = Math.round((totalPayout + payout + Number.EPSILON) * 100) / 100;
      createdEntries.push({
        transactionId: transaction._id,
        receiptNum,
        collectionDate: entry.collectionDate,
        collectionShift: entry.collectionShift,
        litres: entry.litres,
        rate: Number(rateInfo.rate),
        payout,
      });
    }

    await Porter.findByIdAndUpdate(porter._id, {
      $inc: {
        'totals.litresCollected': totalLitres,
        'totals.transactionsCount': normalizedEntries.length,
      },
    }, { session });

    const batchReference = batchId.slice(0, 8).toUpperCase();
    const batchReceipt = receiptFormatter.formatMilkBatchReceipt({
      cooperativeName: cooperative.name,
      receiptNumber: batchReference,
      transactionReference: batchId,
      farmerName: farmer.name,
      farmerCode: farmer.farmer_code || farmer.code || 'N/A',
      entries: createdEntries,
      totalLitres,
      totalPayout,
      walletBalance: runningBalance,
      startDate: firstDate,
      endDate: lastDate,
      issuedAt: new Date(),
      isReprint: false,
    });

    let smsQueued = false;
    let smsJobId = null;
    let smsReason = '';
    if (!farmer.phone) {
      smsReason = 'Farmer has no phone number';
    } else if (cooperative.smsEnabled === false) {
      smsReason = 'SMS is disabled for this cooperative';
    } else {
      const canonicalRows = normalizedEntries
        .map((entry) => `${entry.collectionDate}:${entry.collectionShift}:${entry.litres.toFixed(2)}`)
        .join('|');
      const smsIdempotencyKey = `missed-milk-batch:${crypto.createHash('sha256')
        .update(`${cooperativeId}:${farmerId}:${canonicalRows}`).digest('hex')}`;
      const queued = await smsService.queueSMS({
        to: farmer.phone,
        message: batchReceipt.sms,
        type: 'milk_receipt',
        cooperativeId: cooperative._id,
        farmerId: farmer._id,
        idempotencyKey: smsIdempotencyKey,
        session,
        metadata: {
          receiptNumber: batchReference,
          missedCollectionBatchId: batchId,
          entryMethod: 'manual',
          startDate: firstDate,
          endDate: lastDate,
          totalLitres,
          totalPayout,
          entryCount: createdEntries.length,
        },
      });
      smsQueued = Boolean(queued?.queued);
      smsJobId = queued?.jobId || null;
    }

    await session.commitTransaction();
    logger.info('Missed milk collection batch committed', {
      batchId, farmerId, porterId, entryCount: createdEntries.length,
      totalLitres, totalPayout, smsQueued,
    });
    return {
      success: true,
      batchId,
      batchNumber: batchReference,
      receiptNumber: batchReference,
      farmerName: farmer.name,
      porterName: porter.name,
      entries: createdEntries,
      entryCount: createdEntries.length,
      totalLitres,
      totalPayout,
      previousBalance,
      newBalance: runningBalance,
      smsQueued,
      smsJobId,
      smsReason,
      receipt: batchReceipt,
    };
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    if (error.code === 11000) {
      const duplicate = new Error('A collection record for one of these farmer dates/shifts was saved by another request. Reload the history and retry only the missing shifts.');
      duplicate.code = 'DUPLICATE_MILK_ENTRY';
      duplicate.statusCode = 409;
      error = duplicate;
    } else if (error.code === 112) {
      const conflict = new Error('Another transaction changed this farmer account during the batch. No entries were saved; reload and retry.');
      conflict.code = 'FARMER_BALANCE_CONFLICT';
      conflict.statusCode = 409;
      error = conflict;
    }
    logger.error('Missed milk collection batch failed', {
      farmerId, porterId, entryCount: normalizedEntries.length, error: error.message,
    });
    throw error;
  } finally {
    await session.endSession();
  }
};

module.exports = {
  getKenyaDateString,
  getDailyTotal,
  getMonthlySummary,
  addManualMilkEntry,
  addManualMilkEntryBatch
};