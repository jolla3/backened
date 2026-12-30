const syncService = require('../services/syncService');
const deviceService = require('../services/deviceService');
const transactionService = require('../services/transactionService');
const logger = require('../utils/logger');
const { runWalletTransaction } = require('../utils/walletLedger');

const postBatch = async (req, res) => {
  const cooperativeId = req.user?.cooperativeId;
  const adminId = req.user?.id || req.user?._id;

  if (!cooperativeId) {
    logger.error('Sync batch failed – missing cooperativeId in token', {
      adminId,
      user: req.user,
    });
    return res.status(400).json({ error: 'Invalid token: cooperativeId missing' });
  }

  try {
    const { batch } = req.body;

    if (!Array.isArray(batch) || batch.length === 0) {
      return res.status(400).json({ error: 'batch must be a non-empty array' });
    }

    const context = { actorId: adminId, device: req.device };
    const result = await runWalletTransaction(async (session) => (
      syncService.reconcileDeltas(batch, cooperativeId, session, context)
    ), { maxAttempts: 3 });

    if (typeof transactionService.attachSmsStatusToSyncResults === 'function') {
      await transactionService.attachSmsStatusToSyncResults(result.results);
    }
    await deviceService.markSynced(req.device);
    res.json(result);
  } catch (error) {
    logger.error('Sync batch failed', {
      error: error.message,
      cooperativeId,
      adminId,
    });
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const postDeltas = async (req, res) => {
  const cooperativeId = req.user?.cooperativeId;
  const adminId = req.user?.id || req.user?._id;

  if (!cooperativeId) {
    logger.error('Sync deltas failed – missing cooperativeId in token', {
      adminId,
      user: req.user,
    });
    return res.status(400).json({ error: 'Invalid token: cooperativeId missing' });
  }

  try {
    const { deltas } = req.body;

    if (!Array.isArray(deltas) || deltas.length === 0) {
      return res.status(400).json({ error: 'deltas must be a non-empty array' });
    }

    const context = { actorId: adminId, device: req.device };
    const result = await runWalletTransaction(async (session) => (
      syncService.reconcileDeltas(deltas, cooperativeId, session, context)
    ), { maxAttempts: 3 });

    if (typeof transactionService.attachSmsStatusToSyncResults === 'function') {
      await transactionService.attachSmsStatusToSyncResults(result.results);
    }
    await deviceService.markSynced(req.device);
    res.json(result);
  } catch (error) {
    logger.error('Sync deltas failed', {
      error: error.message,
      cooperativeId,
      adminId,
    });
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

module.exports = { postBatch, postDeltas };