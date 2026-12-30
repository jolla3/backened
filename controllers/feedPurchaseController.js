const mongoose = require('mongoose');
const feedPurchaseService = require('../services/feedPurchaseService');
const logger = require('../utils/logger');
const { runWalletTransaction } = require('../utils/walletLedger');

const getFeedPurchaseFarmers = async (req, res) => {
  try {
    const { q = '' } = req.query;
    if (!q || q.length < 2) {
      return res.status(400).json({ error: 'Search term must be at least 2 characters' });
    }
    const farmer = await feedPurchaseService.getFeedPurchaseFarmer(q, req.user.cooperativeId);
    res.json({ farmers: [farmer], count: 1 });
  } catch (error) {
    logger.error('Get feed purchase farmers failed', { error: error.message });
    res.status(400).json({ error: error.message });
  }
};

const purchaseFeed = async (req, res) => {
  try {
    const { farmerId, products, paymentMethod = 'balance', collectedBy } = req.body;
    const adminId = req.user.id;
    const cooperativeId = req.user.cooperativeId;

    if (!farmerId) throw new Error('Farmer ID is required');
    if (!Array.isArray(products) || products.length === 0) {
      throw new Error('Products array is required and cannot be empty');
    }

    const result = await runWalletTransaction(async (session) => (
      feedPurchaseService.purchaseFeed(
        {
          farmerId,
          products,
          adminId,
          cooperativeId,
          paymentMethod,
          collectedBy,
          clientIdempotencyKey:
            req.body?.clientIdempotencyKey ||
            req.body?.idempotencyKey ||
            req.get('x-idempotency-key') ||
            req.get('x-request-id'),
        },
        session
      )
    ), { maxAttempts: 3 });

    // Queue the receipt only after the business transaction is durable. A
    // failed commit must never leave an SMS for a purchase that did not happen.
    let smsQueued = false;
    // A replay has no SMS context by design: its first committed attempt may
    // already have queued the Celcom message, so report UNKNOWN rather than
    // falsely claiming it was not queued or sending a duplicate.
    let smsQueueStatus = result.duplicate ? 'unknown' : 'not_queued';
    if (result.smsContext) {
      try {
        const smsResult = await feedPurchaseService.queuePurchaseSms(result);
        if (smsResult == null) {
          smsQueueStatus = 'unknown';
        } else {
          smsQueued = Boolean(smsResult.queued);
          smsQueueStatus = smsQueued ? 'queued' : 'not_queued';
        }
      } catch (smsError) {
        smsQueueStatus = 'unknown';
        logger.error('Feed SMS queueing failed after commit', { error: smsError.message });
      }
    }

    result.smsQueued = smsQueued;
    result.smsQueueStatus = smsQueueStatus;
    if (result.smsContext) delete result.smsContext;
    res.json(result);
  } catch (error) {
    logger.error('Feed purchase failed', {
      error: error.message,
      adminId: req.user?.id,
      farmerId: req.body?.farmerId
    });
    res.status(error.statusCode || 400).json({ error: error.message });
  }
};

module.exports = {
  getFeedPurchaseFarmers,
  purchaseFeed
};