const milkService = require('../services/milkService');
const logger = require('../utils/logger');
const { isValidDateString } = require('../utils/dateUtils');

const getDailyTotal = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const { date } = req.query;

    if (date && !isValidDateString(date)) {
      return res.status(400).json({
        error: 'Invalid date. Expected YYYY-MM-DD with a real date.'
      });
    }

    const total = await milkService.getDailyTotal(cooperativeId, date);
    res.json(total);
  } catch (error) {
    logger.error('Daily total failed', { error: error.message, coopId: req.user.cooperativeId });
    // If error is about cooperative not found, return 404
    if (error.message === 'Cooperative not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

const getMonthlySummary = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const year = parseInt(req.query.year);
    const month = parseInt(req.query.month);

    if (isNaN(year) || isNaN(month) || month < 1 || month > 12) {
      return res.status(400).json({ error: 'Invalid year or month' });
    }

    const summary = await milkService.getMonthlySummary(year, month, cooperativeId);
    res.json(summary);
  } catch (error) {
    logger.error('Monthly summary failed', { error: error.message, coopId: req.user.cooperativeId });
    if (error.message === 'Cooperative not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

const addManualMilkEntry = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const createdBy = req.user.id;

    const {
      farmerId,
      porterId,
      litres,
      collectionDate,
      collectionShift,
      zoneId,
      zone
    } = req.body;

    const result = await milkService.addManualMilkEntry({
      cooperativeId,
      farmerId,
      porterId,
      litres,
      collectionDate,
      collectionShift,
      zoneId,
      zone,
      createdBy
    });

    res.status(201).json(result);
  } catch (error) {
    // Handle duplicate specifically
    if (error.code === 'DUPLICATE_MILK_ENTRY') {
      return res.status(error.statusCode || 409).json({
        success: false,
        code: error.code,
        error: error.message
      });
    }

    // Cooperative not found
    if (error.message === 'Cooperative not found') {
      return res.status(404).json({ error: error.message });
    }

    // Farmer not found
    if (error.message.includes('Farmer not found')) {
      return res.status(404).json({ error: error.message });
    }

    // Porter not found
    if (error.message.includes('Porter not found')) {
      return res.status(404).json({ error: error.message });
    }

    // Invalid input (validation errors)
    if (
      error.message.includes('required') ||
      error.message.includes('Invalid') ||
      error.message.includes('must be')
    ) {
      return res.status(400).json({ error: error.message });
    }

    // Unexpected errors
    logger.error('Manual milk entry failed', {
      error: error.message,
      coopId: req.user?.cooperativeId
    });
    res.status(500).json({ error: 'Internal server error' });
  }
};

const addManualMilkEntryBatch = async (req, res) => {
  try {
    const result = await milkService.addManualMilkEntryBatch({
      cooperativeId: req.user.cooperativeId,
      createdBy: req.user.id,
      farmerId: req.body.farmerId,
      porterId: req.body.porterId,
      entries: req.body.entries,
      zoneId: req.body.zoneId,
      zone: req.body.zone,
    });
    res.status(201).json(result);
  } catch (error) {
    if (error.code === 'DUPLICATE_MILK_ENTRY' || error.code === 'FARMER_BALANCE_CONFLICT') {
      return res.status(error.statusCode || 409).json({
        success: false,
        code: error.code,
        error: error.message,
        duplicates: error.duplicates || [],
      });
    }
    if (error.message === 'Cooperative not found') {
      return res.status(404).json({ success: false, error: error.message });
    }
    if (error.message.includes('Farmer not found') || error.message.includes('Porter not found')) {
      return res.status(404).json({ success: false, error: error.message });
    }
    if (error.message.includes('required') || error.message.includes('Invalid')
      || error.message.includes('must be') || error.message.includes('cannot')
      || error.message.includes('Provide') || error.message.includes('appear only once')
      || error.message.includes('span more than') || error.message.includes('greater than')
      || error.message.includes('at least') || error.message.includes('rate is configured')) {
      return res.status(400).json({ success: false, error: error.message });
    }
    logger.error('Manual milk batch failed', {
      error: error.message,
      coopId: req.user?.cooperativeId,
    });
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
};

module.exports = {
  getDailyTotal,
  getMonthlySummary,
  addManualMilkEntry,
  addManualMilkEntryBatch
};
const milkCorrectionService = require('../services/milkCorrectionService');

/**
 * GET /api/farmers/:id/milk-entries
 * or GET /api/milk/farmer/:farmerId/entries
 */
const listFarmerMilkEntries = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const farmerId = req.params.id || req.params.farmerId;
    const { limit, startDate, endDate } = req.query;

    const result = await milkCorrectionService.listFarmerMilkEntries({
      farmerId,
      cooperativeId,
      limit,
      startDate: startDate || null,
      endDate: endDate || null,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error('List farmer milk entries failed', {
      error: error.message,
      coopId: req.user?.cooperativeId,
    });
    res.status(400).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/farmers/:id/milk-corrections
 * Body: { transactionId, litres, collectionDate?, collectionShift?, reason?, resendSms? }
 */
const correctFarmerMilkEntry = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const userId = req.user.id;
    const farmerId = req.params.id || req.params.farmerId;
    const {
      transactionId,
      litres,
      collectionDate,
      collectionShift,
      reason,
      resendSms,
    } = req.body;

    const result = await milkCorrectionService.correctMilkEntry({
      farmerId,
      cooperativeId,
      userId,
      transactionId,
      litres,
      collectionDate: collectionDate || null,
      collectionShift: collectionShift || null,
      reason: reason || '',
      resendSms: Boolean(resendSms),
    });
    res.json(result);
  } catch (error) {
    logger.error('Correct milk entry failed', {
      error: error.message,
      coopId: req.user?.cooperativeId,
    });
    res.status(400).json({ success: false, error: error.message });
  }
};

module.exports.listFarmerMilkEntries = listFarmerMilkEntries;
module.exports.correctFarmerMilkEntry = correctFarmerMilkEntry;