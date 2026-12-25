const Joi = require('joi');
const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const {
  recordMilkTransaction: recordMilkTxService,
  getFarmerHistory: getFarmerHistoryService,
  syncOfflineTransactions: syncOfflineTxService,
  verifyTransaction: verifyTxService,
  findFarmerByCode: findFarmerService,
  getPorterPerformance: getPorterPerformanceService,
  getDailySummary: getDailySummaryService,
  getFarmersCollectedByPorter: getFarmersCollectedByPorterService,
  getPerformanceChartData: getPerformanceChartDataService,
  getTopFarmers: getTopFarmersService,
  getZonePerformance: getZonePerformanceService,
  getPorterRanking: getPorterRankingService,
  searchFarmersService,
  getOfflineBootstrapService,
  getCurrentMilkRateService,
} = require('../services/posService');
const { milkTransactionSchema, farmerCodeSchema } = require('../validators/posValidator');
const logger = require('../utils/logger');
const { resolvePosFarmer } = require('../services/posFarmerIdentity');
const { addManualMilkEntryBatch } = require('../services/milkService');

// ── Validation schemas ──────────────────────────────────

const periodSchema = Joi.string().valid('today', 'yesterday', 'week', 'month', 'last7days', 'last30days').default('today');
const dateSchema = Joi.string().isoDate();
const limitSchema = Joi.number().integer().min(0).max(500).default(50);
const offsetSchema = Joi.number().integer().min(0).default(0);
const entitySchema = Joi.string().valid('porter', 'farmer', 'overall').required();
const metricSchema = Joi.string().valid('litres', 'transactions', 'payout').default('litres');
const periodGroupSchema = Joi.string().valid('hour', 'day', 'week', 'month').default('day');
const sortBySchema = Joi.string().valid('litres', 'payout').default('litres');

// ── Helper: get cooperativeId from token ──────────────

const getCooperativeId = (req) => req.user?.cooperativeId || null;

// ── Helper: compare ObjectId safely ─────────────────────

const compareObjectId = (id1, id2) => {
  if (!id1 || !id2) return false;
  return id1.toString() === id2.toString();
};

// ─── 1. Search Farmers ──────────────────────────────────

const searchFarmers = async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || !q.trim()) {
      return res.status(400).json({ error: 'Search query is required' });
    }

    const cooperativeId = getCooperativeId(req);
    if (!cooperativeId) {
      return res.status(403).json({ error: 'Cooperative not identified' });
    }

    const results = await searchFarmersService(q.trim(), cooperativeId);
    res.json({ success: true, data: results });
  } catch (error) {
    logger.error('Farmer search failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 2. Record Milk Transaction ──────────────────────────

const recordMilkTransaction = async (req, res) => {
  try {
    const { error, value } = milkTransactionSchema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const {
      farmer_id,
      farmer_code,
      litres,
      porter_id,
      zone,
      device_seq_num,
      timestamp_local,
      cooperativeId
    } = value;

    const tokenCoop = getCooperativeId(req);
    if (tokenCoop && !compareObjectId(cooperativeId, tokenCoop)) {
      return res.status(403).json({ error: 'Cooperative mismatch' });
    }

    const device = req.device;
    const branch_id = req.branch_id;

    if (device.revoked || !device.approved) {
      return res.status(403).json({ error: 'Device not authorized' });
    }
    if (device.branch && device.branch !== branch_id) {
      return res.status(403).json({ error: 'Device branch mismatch' });
    }

    let farmer;
    try {
      farmer = await resolvePosFarmer({ farmerId: farmer_id, farmerCode: farmer_code, cooperativeId });
    } catch (identityError) {
      return res.status(identityError.statusCode || 400).json({
        success: false,
        code: identityError.code || 'FARMER_IDENTITY_INVALID',
        error: identityError.message,
      });
    }

    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const result = await recordMilkTxService({
      farmer_code: farmer.farmer_code || farmer_code || '',
      farmer_id: farmer._id,
      litres,
      porter_id,
      zone,
      device_id: device.uuid,
      branch_id,
      device_seq_num,
      timestamp_local: timestamp_local ? new Date(timestamp_local) : new Date(),
      cooperativeId,
      userId,
      clientIdempotencyKey: value.idempotency_key || value.clientIdempotencyKey,
      clientId: value.client_id || value.clientId,
      collectionDate: value.collectionDate || value.collection_date,
      collectionShift: value.collectionShift || value.collection_shift,
      collectionTime: value.collectionTime || value.collection_time,
      rateSnapshot: value.rate_snapshot ?? value.rateSnapshot,
      rateVersionId: value.rate_version_id ?? value.rateVersionId,
    });

    res.json({
      success: true,
      transaction: {
        id: result.transaction._id,
        receiptNum: result.receiptNum,
        serverSeqNum: result.serverSeqNum,
        qrUrl: result.qrUrl,
        status: 'completed',
        payout: result.payout ?? result.transaction.payout,
        rate: result.rate ?? result.transaction.rate ?? null,
        timestamp_local: result.transaction.timestamp_local,
        timestamp_server: result.transaction.timestamp_server,
        collectionDate: result.transaction.collectionDate,
        collectionShift: result.transaction.collectionShift,
        rate_version_id: result.transaction.rate_version_id,
      },
      farmer: {
        code: result.farmer_code,
        name: result.farmer_name,
        newBalance: result.newBalance,
      },
      receipt: {
        thermalData: result.receipt?.thermalReceipt || null,
        // The POS printer consumes text; normalize legacy escaped line breaks
        // so the H10S bridge receives actual lines rather than literal "\n".
        printable: typeof result.receipt?.printable === 'string'
          ? result.receipt.printable.replace(/\\n/g, '\n')
          : null,
        document: result.receipt?.document || null,
        copies: result.receipt?.copies || null,
        qrImage: result.qrImage || null,
        preview: result.receipt?.preview || result.receipt?.sms || null,
        receiptNum: result.receiptNum,
      },
      duplicate: result.duplicate === true,
      payout: result.payout ?? result.transaction.payout,
      smsQueueStatus: result.smsQueueStatus || 'unknown',
    });
  } catch (error) {
    logger.error('Record milk failed', { error: error.message });
    const status = error.statusCode || 400;
    res.status(status).json({ error: error.message });
  }
};

// ─── Missed Collection Batch (device-authenticated porter) ──
const addPorterMissedMilkEntryBatch = async (req, res) => {
  try {
    const cooperativeId = getCooperativeId(req);
    if (!cooperativeId) return res.status(403).json({ success: false, error: 'Cooperative not identified' });
    if (String(req.user?.role || '').toLowerCase() !== 'porter') {
      return res.status(403).json({ success: false, error: 'Only the authenticated porter can submit missed collections from the POS' });
    }

    const device = req.device;
    if (!device || device.revoked || !device.approved) {
      return res.status(403).json({ success: false, error: 'Device not authorized' });
    }

    const farmerIdentity = await resolvePosFarmer({
      farmerId: req.body.farmerId || req.body.farmer_id,
      farmerCode: req.body.farmerCode || req.body.farmer_code,
      cooperativeId,
    });

    const result = await addManualMilkEntryBatch({
      cooperativeId,
      farmerId: farmerIdentity._id,
      porterId: req.user.id,
      createdBy: req.user.id,
      entries: req.body.entries,
      zoneId: req.body.zoneId || farmerIdentity.zoneId || null,
      zone: req.body.zone || farmerIdentity.zoneName || farmerIdentity.zone || '',
      deviceId: device.uuid,
      branchId: req.branch_id || device.branch_id || null,
    });
    return res.status(201).json(result);
  } catch (error) {
    if (error.code === 'DUPLICATE_MILK_ENTRY' || error.code === 'FARMER_BALANCE_CONFLICT') {
      return res.status(error.statusCode || 409).json({ success: false, code: error.code, error: error.message, duplicates: error.duplicates || [] });
    }
    if (error.statusCode && error.statusCode < 500) {
      return res.status(error.statusCode).json({ success: false, code: error.code, error: error.message });
    }
    if (error.message.includes('not found') || error.message.includes('inactive')) {
      return res.status(404).json({ success: false, error: error.message });
    }
    if (error.message.includes('required') || error.message.includes('invalid')
      || error.message.includes('must be') || error.message.includes('cannot')
      || error.message.includes('Provide') || error.message.includes('appear only once')
      || error.message.includes('span more than') || error.message.includes('greater than')
      || error.message.includes('at least') || error.message.includes('rate is configured')) {
      return res.status(400).json({ success: false, error: error.message });
    }
    logger.error('POS missed milk batch failed', { error: error.message, cooperativeId: req.user?.cooperativeId });
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
};

// ─── Porter AM/PM Shift Summary (completed server records only) ──
const getMyShiftSummary = async (req, res) => {
  try {
    const { error, value } = Joi.object({
      date: dateSchema.required(),
      shift: Joi.string().valid('AM', 'PM').required(),
    }).validate(req.query);
    if (error) return res.status(400).json({ success: false, error: error.details[0].message });

    const cooperativeId = getCooperativeId(req);
    const porterId = req.user?.id;
    const device = req.device;
    if (!cooperativeId || !porterId) {
      return res.status(403).json({ success: false, error: 'Porter and cooperative identity are required' });
    }
    if (String(req.user?.role || '').toLowerCase() !== 'porter') {
      return res.status(403).json({ success: false, error: 'Only the authenticated porter can request this shift summary' });
    }
    if (!device || device.revoked || !device.approved) {
      return res.status(403).json({ success: false, error: 'Device not authorized' });
    }

    const coopObjectId = new mongoose.Types.ObjectId(cooperativeId);
    const porterObjectId = new mongoose.Types.ObjectId(porterId);
    const [porter, records] = await Promise.all([
      Porter.findOne({ _id: porterObjectId, cooperativeId: coopObjectId }).select('name').lean(),
      Transaction.aggregate([
        {
          $match: {
            type: 'milk', status: 'completed', cooperativeId: coopObjectId,
            porter_id: porterObjectId, collectionDate: value.date, collectionShift: value.shift,
          },
        },
        { $sort: { timestamp_server: 1, _id: 1 } },
        {
          $lookup: {
            from: 'farmers', localField: 'farmer_id', foreignField: '_id', as: 'farmerInfo',
          },
        },
        { $unwind: { path: '$farmerInfo', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 1,
            receiptNum: '$receipt_num',
            farmerName: { $ifNull: ['$farmerInfo.name', 'Unknown farmer'] },
            farmerCode: { $ifNull: ['$farmerInfo.farmer_code', ''] },
            litres: 1, payout: 1, zone: 1, timestamp: '$timestamp_server',
          },
        },
      ]),
    ]);

    if (!porter) return res.status(404).json({ success: false, error: 'Porter not found in this cooperative' });
    const totalLitres = records.reduce((sum, row) => sum + (Number(row.litres) || 0), 0);
    const totalPayout = records.reduce((sum, row) => sum + (Number(row.payout) || 0), 0);
    const separator = '--------------------------------';
    const lines = [
      'DAIRY COOPERATIVE', 'PORTER COLLECTION SUMMARY', separator,
      `Porter: ${porter.name}`, `Date: ${value.date}`, `Shift: ${value.shift}`,
      `Farmers/entries: ${records.length}`, separator,
      ...records.map((row, index) =>
        `${index + 1}. ${row.farmerName}${row.farmerCode ? ` (${row.farmerCode})` : ''}\n   ${Number(row.litres || 0).toFixed(2)} L  ${row.receiptNum || ''}`
      ),
      separator, `Total milk: ${totalLitres.toFixed(2)} L`,
      `Total payout: KES ${totalPayout.toFixed(2)}`, separator,
      'Completed server records only.',
    ];

    return res.json({
      success: true, date: value.date, shift: value.shift, porterName: porter.name,
      entryCount: records.length,
      totalLitres: Math.round((totalLitres + Number.EPSILON) * 100) / 100,
      totalPayout: Math.round((totalPayout + Number.EPSILON) * 100) / 100,
      records, printable: records.length ? lines.join('\n') : null,
    });
  } catch (error) {
    logger.error('Porter shift summary failed', { error: error.message });
    return res.status(500).json({ success: false, error: 'Could not load the porter shift summary' });
  }
};

// ─── 3. Verify Transaction ──────────────────────────────

const verifyTransaction = async (req, res) => {
  try {
    const { receiptNum } = req.params;
    const cooperativeId = req.user?.cooperativeId || null;

    const result = await verifyTxService(receiptNum, cooperativeId);
    if (!result.valid) {
      return res.status(404).json({ error: result.error || 'Transaction not found' });
    }

    res.json({ success: true, verified: true, transaction: result.transaction });
  } catch (error) {
    logger.error('Verify failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 4. Porter Performance ──────────────────────────────

const getPorterPerformance = async (req, res) => {
  try {
    const { porter_id } = req.params;
    const { error, value } = Joi.object({ period: periodSchema }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    const result = await getPorterPerformanceService(porter_id, value.period, coopId);
    if (result.error) return res.status(404).json({ error: result.error });

    if (coopId) {
      const porter = await Porter.findById(porter_id).select('cooperativeId').lean();
      if (porter && !compareObjectId(porter.cooperativeId, coopId)) {
        return res.status(403).json({ error: 'Porter does not belong to your cooperative' });
      }
    }

    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Performance failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 5. Daily Summary ────────────────────────────────────

const getDailySummary = async (req, res) => {
  try {
    const { error, value } = Joi.object({
      date: dateSchema.default(new Date().toISOString().split('T')[0]),
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    const result = await getDailySummaryService(value.date, coopId);
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Summary failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 6. Farmer History ──────────────────────────────────

const getFarmerHistory = async (req, res) => {
  try {
    const { farmer_code } = req.params;
    const { error, value } = Joi.object({
      limit: limitSchema,
      offset: offsetSchema,
      startDate: dateSchema,
      endDate: dateSchema,
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    if (!coopId) {
      return res.status(400).json({ error: 'Cooperative ID missing from token' });
    }

    const finalLimit = value.limit === 0 ? 50 : value.limit;

    const result = await getFarmerHistoryService(
      farmer_code,
      {
        limit: finalLimit,
        offset: value.offset,
        startDate: value.startDate,
        endDate: value.endDate,
        cooperativeId: coopId,
      }
    );
    if (result.error) {
      const status = result.error.startsWith('Unauthorized:') ? 403 : 404;
      return res.status(status).json({ success: false, error: result.error });
    }

    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('History failed', { error: error.message });
    res.status(error.statusCode || 500).json({ success: false, code: error.code, error: error.message });
  }
};


// Preferred history endpoint: immutable farmer database ID, scoped to the token cooperative.
const getFarmerHistoryById = async (req, res) => {
  try {
    const { farmerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(farmerId)) {
      return res.status(400).json({ success: false, error: 'Invalid farmer ID' });
    }
    const { error, value } = Joi.object({
      limit: limitSchema,
      offset: offsetSchema,
      startDate: dateSchema,
      endDate: dateSchema,
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });
    const coopId = getCooperativeId(req);
    if (!coopId) return res.status(400).json({ error: 'Cooperative ID missing from token' });
    const finalLimit = value.limit === 0 ? 50 : value.limit;
    const result = await getFarmerHistoryService(farmerId, {
      limit: finalLimit,
      offset: value.offset,
      startDate: value.startDate,
      endDate: value.endDate,
      cooperativeId: coopId,
      byId: true,
    });
    if (result.error) {
      const status = result.error.startsWith('Unauthorized:') ? 403 : 404;
      return res.status(status).json({ success: false, error: result.error });
    }
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('History by farmer ID failed', { error: error.message });
    res.status(error.statusCode || 500).json({ success: false, code: error.code, error: error.message });
  }
};

// ─── 7. Sync Offline ─────────────────────────────────────

const syncOfflineTransactions = async (req, res) => {
  try {
    const { transactions } = req.body;
    const coopId = getCooperativeId(req);
    if (!coopId) {
      return res.status(400).json({ error: 'Cooperative ID missing from token' });
    }

    if (!Array.isArray(transactions) || transactions.length === 0) {
      return res.status(400).json({ error: 'No transactions to sync' });
    }
    if (transactions.length > 1000) {
      return res.status(400).json({ error: 'Maximum 1000 transactions per sync' });
    }

    const invalid = transactions.some(tx => !compareObjectId(tx.cooperativeId, coopId));
    if (invalid) {
      return res.status(403).json({ error: 'Some transactions do not belong to your cooperative' });
    }

    const result = await syncOfflineTxService(transactions, coopId, {
      actorId: req.user?.id,
      device: req.device,
    });
    const deviceService = require('../services/deviceService');
    await deviceService.markSynced(req.device);
    res.json({ success: true, synced: result.synced, failed: result.failed });
  } catch (error) {
    logger.error('Sync failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 8. Farmers Collected by Porter ─────────────────────

const getFarmersCollectedByPorter = async (req, res) => {
  try {
    const { porter_id } = req.params;
    const { error, value } = Joi.object({
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    const result = await getFarmersCollectedByPorterService(
      porter_id,
      value.startDate,
      value.endDate,
      coopId
    );
    if (result.error) return res.status(404).json({ error: result.error });

    if (coopId) {
      const porter = await Porter.findById(porter_id).select('cooperativeId').lean();
      if (porter && !compareObjectId(porter.cooperativeId, coopId)) {
        return res.status(403).json({ error: 'Porter does not belong to your cooperative' });
      }
    }

    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Get farmers collected by porter failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 9. Chart Data ──────────────────────────────────────

const getPerformanceChartData = async (req, res) => {
  try {
    const { error, value } = Joi.object({
      entity: entitySchema,
      id: Joi.string().optional(),
      period: periodGroupSchema,
      metric: metricSchema,
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    if (coopId) {
      if (value.entity === 'porter' && value.id) {
        const porter = await Porter.findById(value.id).select('cooperativeId').lean();
        if (porter && !compareObjectId(porter.cooperativeId, coopId)) {
          return res.status(403).json({ error: 'Porter does not belong to your cooperative' });
        }
      }
      if (value.entity === 'farmer' && value.id) {
        const farmer = await Farmer.findById(value.id).select('cooperativeId').lean();
        if (farmer && !compareObjectId(farmer.cooperativeId, coopId)) {
          return res.status(403).json({ error: 'Farmer does not belong to your cooperative' });
        }
      }
    }

    const result = await getPerformanceChartDataService(value, coopId);
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Chart data failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 10. Top Farmers ─────────────────────────────────────

const getTopFarmers = async (req, res) => {
  try {
    const { error, value } = Joi.object({
      date: dateSchema.optional(),
      limit: limitSchema.default(10),
      sortBy: sortBySchema,
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    const result = await getTopFarmersService(
      { date: value.date, limit: value.limit, sortBy: value.sortBy },
      coopId
    );
    res.json({ success: true, topFarmers: result });
  } catch (error) {
    logger.error('Top farmers failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 11. Zone Performance ──────────────────────────────

const getZonePerformance = async (req, res) => {
  try {
    const { error, value } = Joi.object({
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    const dateRange = (value.startDate && value.endDate)
      ? { start: new Date(value.startDate), end: new Date(value.endDate) }
      : null;
    const result = await getZonePerformanceService({ dateRange }, coopId);
    res.json({ success: true, zones: result });
  } catch (error) {
    logger.error('Zone performance failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── 12. Porter Ranking ────────────────────────────────

const getPorterRanking = async (req, res) => {
  try {
    const { error, value } = Joi.object({
      period: periodSchema.default('today'),
      limit: limitSchema.default(5),
    }).validate(req.query);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const coopId = getCooperativeId(req);
    const result = await getPorterRankingService(
      { period: value.period, limit: value.limit },
      coopId
    );
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Porter ranking failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ── Exports ─────────────────────────────────────────────

// ─── 12. Offline bootstrap / current rate (porter-authenticated) ──

const getOfflineData = async (req, res) => {
  try {
    const cooperativeId = getCooperativeId(req);
    if (!cooperativeId) {
      return res.status(403).json({ error: 'Cooperative not identified' });
    }
    const data = await getOfflineBootstrapService(cooperativeId);
    res.json({ success: true, data });
  } catch (error) {
    logger.error('Offline bootstrap failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

const getCurrentMilkRate = async (req, res) => {
  try {
    const cooperativeId = getCooperativeId(req);
    if (!cooperativeId) {
      return res.status(403).json({ error: 'Cooperative not identified' });
    }
    const rate = await getCurrentMilkRateService(cooperativeId, req.query?.date);
    if (!rate) {
      return res.status(404).json({ error: 'No active milk rate configured' });
    }
    res.json({ success: true, data: rate });
  } catch (error) {
    logger.error('Current milk rate failed', { error: error.message });
    const status = /invalid|required/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message });
  }
};

module.exports = {
  searchFarmers,
  getOfflineData,
  getCurrentMilkRate,
  recordMilkTransaction,
  addPorterMissedMilkEntryBatch,
  getMyShiftSummary,
  verifyTransaction,
  getPorterPerformance,
  getDailySummary,
  syncOfflineTransactions,
  getFarmerHistory,
  getFarmerHistoryById,
  getFarmersCollectedByPorter,
  getPerformanceChartData,
  getTopFarmers,
  getZonePerformance,
  getPorterRanking,
}; 