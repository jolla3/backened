const service = require('../services/milkRateReconciliationService');
const logger = require('../utils/logger');

const getRequestContext = (req) => ({
  developerId: req.user?.id,
  ipAddress: req.ip || req.connection?.remoteAddress || req.headers['x-forwarded-for'] || 'unknown',
  userAgent: req.headers['user-agent'] || 'unknown',
});

const getRates = async (req, res) => {
  try {
    const rates = await service.getRates(req.params.cooperativeId);
    res.json({ success: true, data: rates });
  } catch (error) {
    logger.error('Developer milk rate history failed', { error: error.message });
    res.status(error.statusCode || 400).json({ success: false, error: error.message });
  }
};

const preview = async (req, res) => {
  try {
    const result = await service.createPreview({
      ...req.body,
      ...getRequestContext(req),
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    logger.error('Developer milk rate reconciliation preview failed', {
      error: error.message,
      cooperativeId: req.body?.cooperativeId,
    });
    res.status(error.statusCode || 400).json({ success: false, error: error.message });
  }
};

const apply = async (req, res) => {
  try {
    const result = await service.applyReconciliation({
      id: req.params.id,
      ...getRequestContext(req),
    });
    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('Developer milk rate reconciliation apply failed', {
      error: error.message,
      reconciliationId: req.params.id,
    });
    res.status(error.statusCode || 400).json({ success: false, error: error.message });
  }
};

const listRuns = async (req, res) => {
  try {
    const result = await service.listRuns(req.query);
    res.json({ success: true, data: result });
  } catch (error) {
    logger.error('Developer milk rate reconciliation history failed', { error: error.message });
    res.status(error.statusCode || 400).json({ success: false, error: error.message });
  }
};

module.exports = { getRates, preview, apply, listRuns };
