const purgeService = require('../services/milkTransactionPurgeService');
const logger = require('../utils/logger');

const preview = async (req, res) => {
  try {
    const data = await purgeService.previewMilkTransactionPurge({
      transactionId: req.body?.transactionId,
      receiptNumber: req.body?.receiptNumber,
    });
    return res.json({ success: true, data });
  } catch (error) {
    const status = Number(error.statusCode) || 400;
    if (status >= 500) logger.error('Milk transaction purge preview failed', { error: error.message });
    return res.status(status).json({ success: false, code: error.code || 'PURGE_PREVIEW_FAILED', error: error.message });
  }
};

const execute = async (req, res) => {
  try {
    const data = await purgeService.executeMilkTransactionPurge({
      transactionId: req.params.transactionId,
      previewHash: req.body?.previewHash,
      receiptNumber: req.body?.receiptNumber,
      confirmReceiptNumber: req.body?.confirmReceiptNumber,
      reason: req.body?.reason,
      developerId: req.user?.id,
      ipAddress: req.ip || req.connection?.remoteAddress || 'unknown',
      userAgent: req.headers?.['user-agent'] || 'unknown',
    });
    return res.json({ success: true, data });
  } catch (error) {
    const status = Number(error.statusCode) || 400;
    if (status >= 500) logger.error('Milk transaction purge execution failed', { error: error.message });
    return res.status(status).json({ success: false, code: error.code || 'PURGE_EXECUTION_FAILED', error: error.message, blockers: error.blockers || [] });
  }
};

module.exports = { preview, execute };
