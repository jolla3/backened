const logger = require('../utils/logger');
const smsService = require('./smsService');
const Farmer = require('../models/farmer');
const Transaction = require('../models/transaction');
const { normalizePhone } = require('../utils/phoneUtils');
const { getKenyaDateString } = require('../utils/dateUtils');

// Hard limit for SMS length (GSM-7)
const MAX_SMS_LENGTH = 160;
const BROADCAST_AUDIENCES = new Set(['all', 'milk_deliverers_this_month']);

/**
 * Generic SMS queue – used for manual / custom notifications to a single recipient.
 */
const queueSMS = async ({
  phone,
  message,
  adminId,
  cooperativeId,
  options = {},
}) => {
  if (!phone || !message) {
    throw new Error('Phone number and message are required');
  }
  if (!adminId) {
    throw new Error('Admin ID is required');
  }
  if (!cooperativeId) {
    throw new Error('Cooperative ID is required');
  }

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    throw new Error('Invalid phone number');
  }

  if (message.length > MAX_SMS_LENGTH) {
    throw new Error(
      `SMS is too long (${message.length} chars). Maximum is ${MAX_SMS_LENGTH} characters.`
    );
  }

  const result = await smsService.queueSMS({
    to: normalizedPhone,
    message,
    type: options.type || 'notification',
    cooperativeId,
    farmerId: options.farmerId || null,
    priority: options.priority || 0,
    metadata: {
      adminId,
      notificationType: options.notificationType || 'manual',
      ...options.metadata,
    },
    expiresAt: options.expiresAt || null,
    idempotencyKey: options.idempotencyKey || null,
  });

  logger.info('Notification SMS queued', {
    phone: normalizedPhone.substring(0, 7) + '****',
    jobId: result.jobId,
    cooperativeId,
    adminId,
    type: options.type || 'notification',
  });

  return result;
};

/**
 * Broadcast SMS to all (or selected) farmers.
 * Looks up farmers internally; controller does not need to import Farmer.
 */
const sendBroadcast = async ({
  message,
  cooperativeId,
  farmerIds = null,
  adminId,
  type = 'broadcast',
  metadata = {},
  audience = 'all',
}) => {
  if (!message) throw new Error('Message is required');
  if (!cooperativeId) throw new Error('Cooperative ID is required');
  if (!adminId) throw new Error('Admin ID is required');
  if (!BROADCAST_AUDIENCES.has(audience)) {
    throw new Error('Invalid broadcast audience');
  }

  // Resolve milk-delivery eligibility from persisted transactions, never browser cache.
  const query = {
    cooperativeId,
    isActive: true,
    phone: { $exists: true, $nin: [null, ''] },
  };

  let businessDate = null;
  if (audience === 'milk_deliverers_this_month') {
    businessDate = getKenyaDateString();
    const monthStart = `${businessDate.slice(0, 7)}-01`;
    const milkFarmerIds = await Transaction.distinct('farmer_id', {
      cooperativeId,
      type: 'milk',
      status: 'completed',
      collectionDate: { $gte: monthStart, $lte: businessDate },
      farmer_id: { $ne: null },
    });
    query._id = { $in: milkFarmerIds };
  }

  // Preserve optional explicit farmer selection by intersecting it with the audience.
  if (farmerIds && Array.isArray(farmerIds) && farmerIds.length > 0) {
    if (query._id) {
      const selectedIds = new Set(farmerIds.map((id) => String(id)));
      query._id.$in = query._id.$in.filter((id) => selectedIds.has(String(id)));
    } else {
      query._id = { $in: farmerIds };
    }
  }

  const farmers = await Farmer.find(query).select('_id phone name farmer_code').lean();

  if (farmers.length === 0) {
    const audienceDescription = audience === 'milk_deliverers_this_month'
      ? 'active milk-delivering farmers this month'
      : 'active farmers';
    throw new Error(`No ${audienceDescription} with phone numbers found`);
  }

  // Queue SMS for each farmer
  const results = [];
  let queued = 0;
  let failed = 0;

  for (const farmer of farmers) {
    try {
      const result = await queueSMS({
        phone: farmer.phone,
        message,
        adminId,
        cooperativeId,
        options: {
          type,
          farmerId: farmer._id,
          notificationType: 'broadcast',
          metadata: {
            ...metadata,
            broadcast: true,
            broadcastAudience: audience,
            ...(businessDate ? { collectionMonth: businessDate.slice(0, 7) } : {}),
          },
        },
      });
      results.push({
        name: farmer.name || 'Unnamed farmer',
        farmerCode: farmer.farmer_code || null,
        phone: farmer.phone,
        status: result.queued ? 'queued' : 'failed',
        ...(!result.queued ? { error: result.error || 'SMS was not accepted into the queue' } : {}),
      });
      if (result.queued) queued++;
      else failed++;
    } catch (err) {
      logger.error('Broadcast: failed to queue for farmer', {
        farmerId: farmer._id,
        error: err.message,
      });
      failed++;
      results.push({
        name: farmer.name || 'Unnamed farmer',
        farmerCode: farmer.farmer_code || null,
        phone: farmer.phone,
        status: 'failed',
        error: err.message,
      });
    }
  }

  logger.info('Broadcast SMS completed', {
    cooperativeId,
    adminId,
    audience,
    total: farmers.length,
    queued,
    failed,
  });

  return {
    total: farmers.length,
    queued,
    failed,
    details: results,
  };
};

/**
 * Send monthly milk summary – fetches farmer details from DB.
 * Now only requires farmerId (and other numeric fields).
 */
const sendMonthlyMilkSummary = async ({
  farmerId,
  cooperativeId,
  period,
  litresDelivered,
  totalPayout,
  totalDeductions,
  adminId = null,
}) => {
  if (!farmerId) throw new Error('Farmer ID is required');
  if (!cooperativeId) throw new Error('Cooperative ID is required');
  if (!period) throw new Error('Settlement period is required');
  if (litresDelivered === undefined || isNaN(Number(litresDelivered))) {
    throw new Error('Valid litresDelivered is required');
  }
  if (totalPayout === undefined || isNaN(Number(totalPayout))) {
    throw new Error('Valid totalPayout is required');
  }
  if (totalDeductions === undefined || isNaN(Number(totalDeductions))) {
    throw new Error('Valid totalDeductions is required');
  }

  // Fetch farmer from DB to get phone and name
  const farmer = await Farmer.findOne({
    _id: farmerId,
    cooperativeId,
    isActive: true,
  }).select('phone name').lean();

  if (!farmer) {
    throw new Error('Farmer not found or inactive');
  }
  if (!farmer.phone) {
    throw new Error('Farmer has no phone number');
  }

  const normalizedPhone = normalizePhone(farmer.phone);
  if (!normalizedPhone) {
    throw new Error('Invalid phone number for farmer');
  }

  const idempotencyKey = `monthly_summary:${cooperativeId}:${farmerId}:${period}`;

  // Call smsService with the resolved phone and name
  const result = await smsService.sendMonthlyMilkSummary(
    normalizedPhone,
    farmer.name || 'Farmer',
    Number(litresDelivered),
    Number(totalPayout),
    Number(totalDeductions),
    cooperativeId,
    {
      farmerId,
      period,
      idempotencyKey,
      metadata: {
        notificationType: 'monthly_summary',
        period,
        adminId,
      },
    }
  );

  logger.info('Monthly milk summary notification queued', {
    farmerId,
    cooperativeId,
    period,
    jobId: result.jobId,
    idempotencyKey,
    adminId,
  });

  return result;
};

/**
 * Send feed transaction notification – fetches farmer details from DB.
 * Now only requires farmerId (and other transaction fields).
 */
const sendFeedTransactionNotification = async ({
  farmerId,
  cooperativeId,
  transactionId,
  productName,
  quantity,
  pricePerUnit,
  totalCost,
  cooperativeName,
  newBalance,
  adminId = null,
  feedAccountingModel = null,
  walletUnchanged = null,
  outstandingFeedDebt = null,
  recoveryPeriodLabel = null,
  recoveryPeriod = null,
}) => {
  if (!farmerId) throw new Error('Farmer ID is required');
  if (!cooperativeId) throw new Error('Cooperative ID is required');
  if (!transactionId) throw new Error('Transaction ID is required');
  if (!productName) throw new Error('Product name is required');
  if (quantity === undefined || isNaN(Number(quantity)) || Number(quantity) <= 0) {
    throw new Error('Valid quantity is required');
  }
  if (pricePerUnit === undefined || isNaN(Number(pricePerUnit)) || Number(pricePerUnit) <= 0) {
    throw new Error('Valid price per unit is required');
  }
  if (totalCost === undefined || isNaN(Number(totalCost)) || Number(totalCost) <= 0) {
    throw new Error('Valid total cost is required');
  }
  if (newBalance === undefined || isNaN(Number(newBalance))) {
    throw new Error('Valid new balance is required');
  }

  // Fetch farmer from DB to get phone and name
  const farmer = await Farmer.findOne({
    _id: farmerId,
    cooperativeId,
    isActive: true,
  }).select('phone name').lean();

  if (!farmer) {
    throw new Error('Farmer not found or inactive');
  }
  if (!farmer.phone) {
    throw new Error('Farmer has no phone number');
  }

  const normalizedPhone = normalizePhone(farmer.phone);
  if (!normalizedPhone) {
    throw new Error('Invalid phone number for farmer');
  }

  const idempotencyKey = `feed_purchase:${cooperativeId}:${transactionId}`;
  const resolvedRecoveryLabel =
    recoveryPeriodLabel ||
    (typeof recoveryPeriod === 'string' ? recoveryPeriod : recoveryPeriod?.label) ||
    null;

  // Call smsService with the resolved phone and name. New balance feed sales
  // are deferred debt by default; callers may explicitly pass
  // feedAccountingModel='LEGACY_WALLET_DEBIT' only for historical wording.
  const result = await smsService.sendFeedTransactionNotification({
    farmerPhone: normalizedPhone,
    farmerName: farmer.name || 'Farmer',
    farmerId,
    productName,
    quantity: Number(quantity),
    pricePerUnit: Number(pricePerUnit),
    totalCost: Number(totalCost),
    cooperativeName: cooperativeName || 'Cooperative',
    newBalance: Number(newBalance),
    cooperativeId,
    idempotencyKey,
    feedAccountingModel: feedAccountingModel || 'DEFERRED_DEBT',
    walletUnchanged: walletUnchanged == null ? true : walletUnchanged,
    outstandingFeedDebt: outstandingFeedDebt == null ? Number(totalCost) : Number(outstandingFeedDebt),
    recoveryPeriodLabel: resolvedRecoveryLabel || 'next milk settlement',
    metadata: {
      notificationType: 'feed_purchase',
      transactionId,
      adminId,
    },
  });

  logger.info('Feed transaction notification queued', {
    farmerId,
    cooperativeId,
    transactionId,
    jobId: result.jobId,
    idempotencyKey,
    adminId,
  });

  return result;
};

/**
 * Legacy – deprecated.
 */
const processSMS = async (job) => {
  logger.warn('processSMS called – deprecated. Use queueSMS() or sendBroadcast().');
  return { success: true };
};

module.exports = {
  queueSMS,
  sendBroadcast,
  sendMonthlyMilkSummary,
  sendFeedTransactionNotification,
  processSMS,
};