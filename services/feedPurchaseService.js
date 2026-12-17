const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Inventory = require('../models/inventory');
const Farmer = require('../models/farmer');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const smsService = require('./smsService');
const transactionService = require('./transactionService');
const logger = require('../utils/logger');
const { updateFarmerBalance } = require('../utils/ledgerUtils');
const { formatFeedReceipt } = require('../utils/receiptFormatter');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator');
  const { getKenyaDateString } = require('../utils/dateUtils');

// ── Helper ──────────────────────────────────────────────
const getFeedPurchaseFarmer = async (identifier, cooperativeId) => {
  const coop = await Cooperative.findById(cooperativeId);
  if (!coop) throw new Error('Cooperative not found');

  const farmer = await Farmer.findOne({
    $and: [
      { cooperativeId: coop._id },
      { isActive: { $ne: false } },
      {
        $or: [
          { farmer_code: identifier },
          { phone: identifier },
          { name: { $regex: identifier, $options: 'i' } }
        ]
      }
    ]
  }).select('farmer_code name phone location currentBalance isActive');

  if (!farmer) {
    throw new Error(`Farmer not found. Try code, phone, or name.`);
  }

  const lastLedger = await Ledger.findOne({
    cooperativeId: coop._id,
    farmerId: farmer._id,
  })
    .sort({ timestamp: -1 })
    .lean();

  const currentBalance = lastLedger ? lastLedger.runningBalance : farmer.currentBalance;

  const milkBalance = currentBalance;

  return {
    id: farmer._id.toString(),
    name: farmer.name,
    farmerCode: farmer.farmer_code,
    phone: farmer.phone,
    location: farmer.location || '',
    milkBalance,
    currentBalance: currentBalance,
    searchIdentifier: identifier
  };
};

const purchaseFeed = async (data, session) => {
  let {
    farmerId,
    products,
    adminId,
    cooperativeId,
    paymentMethod = 'balance',
    collectedBy,
    clientIdempotencyKey,
  } = data;

  if (!['balance', 'cash'].includes(paymentMethod)) {
    throw new Error('Invalid payment method. Must be "balance" or "cash"');
  }
  if (!mongoose.Types.ObjectId.isValid(farmerId)) {
    throw new Error('Invalid farmer ID');
  }
  if (!Array.isArray(products) || products.length === 0) {
    throw new Error('No products specified');
  }

  // Server-side idempotency key when client does not send one
  if (!clientIdempotencyKey) {
    const crypto = require('crypto');
    clientIdempotencyKey = `feed:server:${cooperativeId}:${farmerId}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
    logger.warn('feed purchase missing clientIdempotencyKey – generated server fallback', {
      farmerId,
      cooperativeId,
      clientIdempotencyKey,
    });
  }

  // Request-level idempotency (primary line item key)
  const existing = await Transaction.findOne({
    cooperativeId,
    idempotency_key: clientIdempotencyKey,
    type: 'feed',
  }).session(session);

  if (existing) {
    const farmerDoc = await Farmer.findOne({ _id: farmerId, cooperativeId })
      .session(session)
      .lean();
    const balanceAfter =
      existing.wallet_balance_after != null
        ? existing.wallet_balance_after
        : (farmerDoc?.currentBalance || 0);
    const balanceBefore =
      existing.wallet_balance_before != null
        ? existing.wallet_balance_before
        : null;

    // Load sibling line items for same purchase if present
    let related = [existing];
    if (existing.purchaseId) {
      related = await Transaction.find({
        cooperativeId,
        purchaseId: existing.purchaseId,
        type: 'feed',
      })
        .session(session)
        .lean();
    }

    const totalCost = related.reduce((sum, t) => sum + (t.cost || 0), 0);
    const productIds = related.map((t) => t.product_id).filter(Boolean);
    const inventoryProducts = productIds.length
      ? await Inventory.find({ _id: { $in: productIds }, cooperativeId })
          .session(session)
          .lean()
      : [];
    const productsById = new Map(
      inventoryProducts.map((product) => [String(product._id), product])
    );
    const receiptItems = related.map((transaction) => {
      const productId = String(transaction.product_id?._id || transaction.product_id || '');
      const product = productsById.get(productId);
      const quantity = Number(transaction.quantity || 0);
      const lineTotal = Number(transaction.cost || 0);
      return {
        productName: transaction.productName || product?.name || 'Feed item',
        quantity,
        unit: transaction.unit || product?.unit || 'units',
        category: transaction.category || product?.category || 'Feed',
        unitPrice: quantity > 0 ? lineTotal / quantity : 0,
        lineTotal,
      };
    });
    const cooperativeDoc = await Cooperative.findById(cooperativeId).session(session);
    const collectedByName =
      existing.collectedBy || related.find((transaction) => transaction.collectedBy)?.collectedBy || '';
    const receipt = formatFeedReceipt({
      cooperativeName: cooperativeDoc?.name,
      receiptNumber: existing.receipt_num,
      farmerName: farmerDoc?.name,
      farmerCode: farmerDoc?.farmer_code || farmerDoc?.code || '',
      items: receiptItems,
      total: totalCost,
      walletBalance: balanceAfter,
      paymentMethod: existing.paymentMethod || 'balance',
      collectedBy: collectedByName,
      issuedAt: existing.timestamp_server || existing.createdAt,
    });

    return {
      success: true,
      duplicate: true,
      farmerId,
      farmerName: farmerDoc?.name,
      transactions: related,
      purchaseId: existing.purchaseId ? existing.purchaseId.toString() : null,
      receiptNumber: existing.receipt_num,
      collectedBy: collectedByName,
      totalCost,
      paymentMethod: existing.paymentMethod,
      balanceBefore,
      balanceAfter,
      paymentSummary: {
        method: existing.paymentMethod,
        amount: totalCost,
        balanceAdjusted: existing.paymentMethod === 'balance',
        newBalance: balanceAfter,
      },
      receipt,
    };
  }

  const collectorName = typeof collectedBy === 'string' ? collectedBy.trim() : '';
  if (!collectorName) throw new Error('Collected by is required');
  if (collectorName.length > 120) throw new Error('Collected by must be 120 characters or fewer');

  const cooperative = await Cooperative.findById(cooperativeId).session(session);
  if (!cooperative) throw new Error('Cooperative not found');

  const farmer = await Farmer.findOne({
    _id: farmerId,
    cooperativeId: cooperative._id,
  }).session(session);
  if (!farmer) {
    throw new Error('Farmer not found or does not belong to your cooperative');
  }

  let totalCost = 0;
  const transactions = [];
  const receiptItems = [];
  const branchId = cooperative._id.toString();
  const purchaseId = new mongoose.Types.ObjectId();

  const ALLOW_NEGATIVE_BALANCE =
    cooperative.allowNegativeBalances === true ||
    cooperative.allowFarmerDebt === true ||
    process.env.ALLOW_FARMER_DEBT === 'true';

  const collectionDate = getKenyaDateString();
  const nairobiHour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Nairobi',
      hour: 'numeric',
      hour12: false,
    }).format(new Date())
  );
  const collectionShift = nairobiHour >= 12 ? 'PM' : 'AM';

  // ── Generate ONE coded receipt number for the entire purchase ──
  const purchaseReceiptNum = await generateReceiptNum(cooperative.name);

  // Process each product – price from inventory only
  for (const productData of products) {
    const { productId, quantity, category } = productData;

    if (!productId) throw new Error('Product ID is required');
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      throw new Error('Invalid product ID');
    }
    if (!category) throw new Error('Product category is required');
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error('Product quantity must be a positive integer');
    }

    const product = await Inventory.findOne({
      _id: productId,
      cooperativeId: cooperative._id,
      deleted: { $ne: true },
    }).session(session);
    if (!product) throw new Error(`Product not found: ${productId}`);

    if (category !== product.category) {
      throw new Error(
        `Product category mismatch for ${product.name}. Expected ${product.category}.`
      );
    }
    if (product.stock < quantity) {
      throw new Error(`Insufficient stock: ${product.name} (${product.stock} available)`);
    }

    const unitPrice = Number(
      product.sellingPrice ?? product.price ?? product.unitPrice
    );
    if (isNaN(unitPrice) || unitPrice < 0) {
      throw new Error(`Invalid price configured for product ${product.name}`);
    }

    const cost = quantity * unitPrice;
    totalCost += cost;

    // Reuse the same receipt number for every line item
    const receiptNum = purchaseReceiptNum;
    const serverSeqNum = await transactionService.generateServerSeqNum(branchId);

    const isPrimary = transactions.length === 0;
    const txIdempotencyKey = isPrimary
      ? clientIdempotencyKey
      : `${clientIdempotencyKey}:${productId}`;

    const deviceId = `FEED-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    const transactionData = {
      device_id: deviceId,
      device_seq_num: 0,
      receipt_num: receiptNum,
      server_seq_num: serverSeqNum,
      qr_hash: `FEED-${receiptNum}-${serverSeqNum}`,
      idempotency_key: txIdempotencyKey,
      type: 'feed',
      quantity,
      cost,
      payout: 0,
      farmer_id: farmerId,
      cooperativeId: cooperative._id,
      admin_id: adminId,
      collectedBy: collectorName,
      status: 'completed',
      category,
      productName: product.name,
      unit: product.unit || 'units',
      product_id: productId,
      timestamp_server: new Date(),
      timestamp_local: new Date(),
      paymentMethod,
      balanceAdjusted: paymentMethod === 'balance',
      createdBy: adminId,
      collectionDate,
      collectionShift,
      purchaseId,
    };

    const [tx] = await Transaction.create([transactionData], { session });
    transactions.push(tx);

    // Guarded atomic decrement: concurrent purchases cannot oversell.
    const decremented = await Inventory.findOneAndUpdate(
      {
        _id: product._id,
        cooperativeId: cooperative._id,
        deleted: { $ne: true },
        stock: { $gte: quantity },
      },
      { $inc: { stock: -quantity }, $set: { updated_by: adminId, updatedAt: new Date() } },
      { new: true, session }
    );
    if (!decremented) {
      throw new Error(`Insufficient stock: ${product.name}`);
    }

    receiptItems.push({
      productName: product.name,
      quantity,
      unit: product.unit,
      category,
      unitPrice,
      lineTotal: cost,
    });
  }

  // Atomic balance from latest ledger (same session)
  const lastLedger = await Ledger.findOne({
    cooperativeId: cooperative._id,
    farmerId: farmer._id,
  })
    .sort({ timestamp: -1, _id: -1 })
    .session(session)
    .lean();

  const currentRunningBalance = lastLedger
    ? lastLedger.runningBalance
    : (farmer.currentBalance || 0);

  let balanceBefore = currentRunningBalance;
  let balanceAfter = currentRunningBalance;

  if (paymentMethod === 'balance') {
    const newRunningBalance = parseFloat((currentRunningBalance - totalCost).toFixed(2));

    if (!ALLOW_NEGATIVE_BALANCE && newRunningBalance < 0) {
      throw new Error(
        `Insufficient balance. Available: KES ${currentRunningBalance.toFixed(2)}, required: KES ${totalCost.toFixed(2)}`
      );
    }

    // One ledger line per transaction line so product-level financial reports
    // attribute revenue to the correct product rather than the whole basket to
    // the first line.
    let running = currentRunningBalance;
    const ledgerDocs = transactions.map((tx) => {
      running = parseFloat((running - (tx.cost || 0)).toFixed(2));
      return {
        cooperativeId: cooperative._id,
        farmerId: farmer._id,
        transactionId: tx._id,
        type: 'FEED_DEBIT',
        amount: -(tx.cost || 0),
        runningBalance: running,
        description: `Feed purchase - ${purchaseReceiptNum}`,
        reference: purchaseReceiptNum,
        createdBy: adminId,
        metadata: {
          productId: tx.product_id ? tx.product_id.toString() : null,
          quantity: tx.quantity,
          paymentMethod: 'balance',
          clientIdempotencyKey,
          purchaseId: purchaseId.toString(),
        },
        timestamp: new Date(),
      };
    });

    const ledgerEntries = await Ledger.create(ledgerDocs, { session });
    const lastEntry = ledgerEntries[ledgerEntries.length - 1];

    await updateFarmerBalance(farmer._id, running, lastEntry._id, session);

    balanceBefore = currentRunningBalance;
    balanceAfter = running;

    logger.info('Ledger entries created for feed purchase (balance)', {
      farmerId,
      amount: -totalCost,
      runningBalance: running,
      ledgerCount: ledgerEntries.length,
    });
  } else {
    // Cash: record the sale as a ledger movement so cash feed revenue is
    // visible to the same financial reports as balance-funded sales, without
    // changing the farmer's wallet balance.
    const cashEntries = transactions.map((tx) => ({
      cooperativeId: cooperative._id,
      farmerId: farmer._id,
      transactionId: tx._id,
      type: 'FEED_CASH_SALE',
      amount: Math.abs(tx.cost || 0),
      runningBalance: currentRunningBalance,
      description: `Cash feed sale - ${purchaseReceiptNum}`,
      reference: purchaseReceiptNum,
      createdBy: adminId,
      metadata: {
        productId: tx.product_id ? tx.product_id.toString() : null,
        quantity: tx.quantity,
        paymentMethod: 'cash',
        clientIdempotencyKey,
        purchaseId: purchaseId.toString(),
      },
      timestamp: new Date(),
    }));
    await Ledger.create(cashEntries, { session });

    balanceBefore = currentRunningBalance;
    balanceAfter = currentRunningBalance;

    logger.info('Cash feed sale ledger entries created', {
      farmerId,
      totalCost,
      receiptNum: purchaseReceiptNum,
      ledgerCount: cashEntries.length,
    });
  }

  // Persist historical balance snapshot on all line items
  await Transaction.updateMany(
    { _id: { $in: transactions.map((t) => t._id) } },
    {
      $set: {
        wallet_balance_before: balanceBefore,
        wallet_balance_after: balanceAfter,
        purchaseId,
      },
    },
    { session }
  );

  // Receipt (compact SMS via formatFeedReceipt)
  const receipt = formatFeedReceipt({
    cooperativeName: cooperative.name,
    receiptNumber: purchaseReceiptNum,
    farmerName: farmer.name,
    farmerCode: farmer.farmer_code || farmer.code || '',
    items: receiptItems,
    total: totalCost,
    walletBalance: balanceAfter,
    paymentMethod,
    collectedBy: collectorName,
    issuedAt: transactions[0]?.timestamp_server || new Date(),
  });

  // SMS is intentionally NOT sent here: the caller commits the Mongo session
  // afterwards and calls queuePurchaseSms() only once the commit succeeded.
  const smsContext = farmer.phone
    ? {
        to: farmer.phone,
        message: receipt.sms,
        cooperativeId: cooperative._id,
        farmerId: farmer._id,
        transactionIds: transactions.map((t) => t._id.toString()),
        purchaseId: purchaseId.toString(),
        receiptNumber: purchaseReceiptNum,
        totalCost,
        paymentMethod,
        clientIdempotencyKey,
      }
    : null;

  logger.info('Feed purchase prepared', {
    farmerId,
    farmerName: farmer.name,
    productsCount: products.length,
    totalCost,
    paymentMethod,
    balanceBefore,
    balanceAfter,
    receiptNum: purchaseReceiptNum,
    purchaseId: purchaseId.toString(),
    clientIdempotencyKey,
  });

  return {
    success: true,
    duplicate: false,
    farmerId,
    farmerName: farmer.name,
    transactions,
    purchaseId: purchaseId.toString(),
    receiptNumber: purchaseReceiptNum,
    collectedBy: collectorName,
    totalCost,
    paymentMethod,
    balanceBefore,
    balanceAfter,
    paymentSummary: {
      method: paymentMethod,
      amount: totalCost,
      balanceAdjusted: paymentMethod === 'balance',
      newBalance: balanceAfter,
    },
    receipt,
    smsContext,
  };
};

/**
 * Queue the feed receipt SMS after the purchase transaction has committed.
 */
const queuePurchaseSms = async (result) => {
  const context = result?.smsContext;
  if (!context) return null;

  try {
    const smsResult = await smsService.sendSMS({
      to: context.to,
      message: context.message,
      from: process.env.CELCOM_SENDER_ID || 'JOMUGITAGRI',
      type: 'feed_purchase',
      cooperativeId: context.cooperativeId,
      farmerId: context.farmerId,
      priority: 70,
      idempotencyKey: `feed_purchase:${context.transactionIds[0]}`,
      metadata: {
        transactionIds: context.transactionIds,
        purchaseId: context.purchaseId,
        receiptNumber: context.receiptNumber,
        totalCost: context.totalCost,
        paymentMethod: context.paymentMethod,
        clientIdempotencyKey: context.clientIdempotencyKey,
      },
    });

    if (smsResult.queued) {
      logger.info('Feed SMS queued', {
        jobId: smsResult.jobId,
        phone: context.to,
        duplicate: !!smsResult.duplicate,
      });
    }
    return smsResult;
  } catch (smsError) {
    logger.error('Feed SMS failed after commit', {
      phone: context.to,
      error: smsError.message,
    });
    return null;
  }
};

module.exports = {
  getFeedPurchaseFarmer,
  purchaseFeed,
  queuePurchaseSms,
};