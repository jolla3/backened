const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Inventory = require('../models/inventory');
const Farmer = require('../models/farmer');
const Cooperative = require('../models/cooperative');
const Ledger = require('../models/ledger');
const smsService = require('./smsService');
const transactionService = require('./transactionService');
const logger = require('../utils/logger');
const { WALLET_TYPES } = require('../models/ledgerTypes');
const { getWalletBalance } = require('../utils/walletLedger');
const { formatFeedReceipt } = require('../utils/receiptFormatter');
const { generateReceiptNum } = require('../utils/receiptNumberGenerator');
  const { getKenyaDateString, getKenyaHour } = require('../utils/dateUtils');
const { getFeedPeriodForDate } = require('../utils/feedPeriodUtils');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const { createOriginalAllocationForTransaction } = require('./feedAccountingService');
const {
  FEED_ACCOUNTING_MODELS,
  getFeedAccountingModel,
  isDeferredFeedDebt,
  serializeFeedAllocation,
  summarizeFeedAllocations,
  formatSettlementPeriodLabel,
} = require('./feedDebtService');

const serializeRecoveryAllocation = serializeFeedAllocation;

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
    type: { $in: WALLET_TYPES },
  })
    .sort({ postingSeq: -1, timestamp: -1, _id: -1 })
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

  clientIdempotencyKey =
    typeof clientIdempotencyKey === 'string' ? clientIdempotencyKey.trim() : '';
  if (!clientIdempotencyKey) {
    throw new Error('clientIdempotencyKey is required for confirmed feed purchases');
  }
  if (clientIdempotencyKey.length > 200) {
    throw new Error('clientIdempotencyKey must be 200 characters or fewer');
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
    const snapshot =
      related.map((transaction) => transaction.receiptSnapshot).find(Boolean) ||
      existing.receiptSnapshot ||
      null;
    const snapshotItems = Array.isArray(snapshot?.items) ? snapshot.items : receiptItems;
    const receiptTotal = snapshot && Number.isFinite(Number(snapshot.total))
      ? Number(snapshot.total)
      : totalCost;
    const snapshotPaymentMethod = snapshot?.paymentMethod || existing.paymentMethod || 'balance';
    const accountingModel = getFeedAccountingModel(existing);
    const deferredDebt = accountingModel === FEED_ACCOUNTING_MODELS.DEFERRED_DEBT;
    const legacyBalanceAdjusted =
      !deferredDebt && existing.paymentMethod === 'balance';
    const transactionReference =
      snapshot?.transactionReference ||
      (existing.purchaseId ? existing.purchaseId.toString() : String(existing._id || existing.receipt_num));

    const existingAllocations =
      typeof FeedRecoveryAllocation.find === 'function'
        ? await FeedRecoveryAllocation.find({
            cooperativeId,
            transactionId: { $in: related.map((t) => t._id) },
          })
            .sort({ createdAt: 1 })
            .session(session)
            .lean()
        : [];
    const allocationSummary = summarizeFeedAllocations(existingAllocations);
    const snapshotRecoveryYear =
      snapshot?.recoveryPeriod?.year ?? allocationSummary.recoveryPeriod?.year ?? null;
    const snapshotRecoveryMonth =
      snapshot?.recoveryPeriod?.month ?? allocationSummary.recoveryPeriod?.month ?? null;
    const snapshotRecoveryLabel =
      snapshot?.recoveryPeriod?.label ??
      snapshot?.recoveryPeriodLabel ??
      formatSettlementPeriodLabel(snapshotRecoveryYear, snapshotRecoveryMonth) ??
      allocationSummary.recoveryPeriod?.label ??
      null;

    const receipt = formatFeedReceipt({
      cooperativeName: snapshot?.cooperativeName || cooperativeDoc?.name,
      receiptNumber: snapshot?.receiptNumber || existing.receipt_num,
      farmerName: snapshot?.farmerName || farmerDoc?.name,
      farmerCode: snapshot?.farmerCode || farmerDoc?.farmer_code || farmerDoc?.code || '',
      items: snapshotItems,
      total: receiptTotal,
      walletBalance:
        snapshot && snapshot.walletBalance != null ? snapshot.walletBalance : balanceAfter,
      paymentMethod: snapshotPaymentMethod,
      collectedBy: snapshot?.collectedBy || collectedByName,
      issuedAt: snapshot?.issuedAt || existing.timestamp_server || existing.createdAt,
      transactionReference,
      isReprint: true,
      feedAccountingModel: deferredDebt ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT : accountingModel,
      recoveryYear: snapshotRecoveryYear,
      recoveryMonth: snapshotRecoveryMonth,
      recoveryPeriodLabel: snapshotRecoveryLabel,
      outstandingFeedDebt:
        snapshot?.outstandingFeedDebt != null ? snapshot.outstandingFeedDebt : totalCost,
    });
    const feedPeriodSnapshot = existing.feedPeriod || null;
    return {
      success: true,
      duplicate: true,
      reprint: true,
      farmerId,
      farmerName: farmerDoc?.name,
      transactions: related,
      purchaseId: existing.purchaseId ? existing.purchaseId.toString() : null,
      transactionReference,
      receiptNumber: existing.receipt_num,
      collectedBy: collectedByName,
      totalCost,
      paymentMethod: existing.paymentMethod,
      feedAccountingModel: accountingModel,
      feedPeriod: feedPeriodSnapshot,
      businessDate:
        feedPeriodSnapshot?.businessDate || existing.collectionDate || null,
      postedAt:
        (existing.createdAt && new Date(existing.createdAt).toISOString()) ||
        (existing.timestamp_server && new Date(existing.timestamp_server).toISOString()) ||
        null,
      recoveryAllocations: allocationSummary.allocations,
      feedDebt: {
        ...allocationSummary,
        accountingModel,
        outstandingAmount: deferredDebt ? allocationSummary.deferredOutstandingAmount : 0,
      },
      outstandingFeedDebt: deferredDebt
        ? allocationSummary.deferredOutstandingAmount
        : 0,
      balanceBefore,
      balanceAfter,
      paymentSummary: {
        method: existing.paymentMethod,
        amount: totalCost,
        balanceAdjusted: legacyBalanceAdjusted,
        walletUnchanged: deferredDebt ? true : existing.paymentMethod === 'cash',
        newBalance: balanceAfter,
        outstandingFeedDebt: deferredDebt ? allocationSummary.deferredOutstandingAmount : 0,
        recoveryPeriod: allocationSummary.recoveryPeriod,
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
  const purchaseTimestamp = new Date();

  const collectionDate = getKenyaDateString(purchaseTimestamp);
  const nairobiHour = getKenyaHour(purchaseTimestamp);
  const collectionShift = nairobiHour >= 12 ? 'PM' : 'AM';
  const feedPeriodRaw = getFeedPeriodForDate(purchaseTimestamp, cooperative.feedClosingDay);
  const feedPeriod = {
    closingDay: feedPeriodRaw.closingDay,
    businessDate: feedPeriodRaw.businessDate,
    periodKey: feedPeriodRaw.periodKey,
    periodStart: feedPeriodRaw.periodStart,
    periodEnd: feedPeriodRaw.periodEnd,
    periodEndExclusive: feedPeriodRaw.periodEndExclusive,
  };

  // ── Generate ONE coded receipt number for the entire purchase ──
  const purchaseReceiptNum = await generateReceiptNum(cooperative.name);

  // Process each product – price from inventory only
  for (let productIndex = 0; productIndex < products.length; productIndex += 1) {
    const productData = products[productIndex];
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

    const isPrimary = productIndex === 0;
    const txIdempotencyKey = isPrimary
      ? clientIdempotencyKey
      : `${clientIdempotencyKey}:${productIndex}:${productId}`;

    const deviceId = `FEED-${purchaseId.toString()}`;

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
      timestamp_server: purchaseTimestamp,
      timestamp_local: purchaseTimestamp,
      paymentMethod,
      // Balance feed purchases now create separate traceable debt recovered
      // only in settlement; wallet is never debited at purchase time.
      feedAccountingModel:
        paymentMethod === 'balance' ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT : undefined,
      balanceAdjusted: false,
      createdBy: adminId,
      collectionDate,
      collectionShift,
      purchaseId,
      feedPeriod,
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
      { returnDocument: 'after', session }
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

  // Refresh the wallet projection from the authoritative wallet journal.
  // Neither cash sales nor deferred-debt feed purchases are wallet movements,
  // so no FEED_DEBIT ledger row is ever created here. The wallet snapshot is
  // recorded unchanged on the sale line for receipt integrity.
  const walletSnapshot = await getWalletBalance({
    cooperativeId: cooperative._id,
    farmerId: farmer._id,
    session,
  });
  const currentRunningBalance = walletSnapshot.balance;
  const balanceBefore = currentRunningBalance;
  const balanceAfter = currentRunningBalance;

  // Feed recovery allocation subledger (balance-funded lines only). This runs
  // in the same transaction as the stock decrement; cash sales create no
  // allocation. Late/offline acceptance is handled by the sync path using the
  // same frozen feedPeriod snapshot.
  const recoveryAllocations = [];
  if (paymentMethod === 'balance') {
    for (const tx of transactions) {
      const allocation = await createOriginalAllocationForTransaction({
        transaction: tx,
        cooperativeId: cooperative._id,
        createdBy: adminId,
        reason: `Feed purchase ${purchaseReceiptNum}`,
        session,
      });
      if (allocation) recoveryAllocations.push(allocation);
    }
  }
  const allocationSummary = summarizeFeedAllocations(recoveryAllocations);
  const recoveryPeriod = allocationSummary.recoveryPeriod;
  const deferredDebt = paymentMethod === 'balance';

  // Receipt (compact SMS via formatFeedReceipt). Persist the exact receipt
  // inputs on the transaction lines so reprints/duplicate replays are stable
  // after later inventory or cooperative profile edits.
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
    issuedAt: purchaseTimestamp,
    transactionReference: purchaseId.toString(),
    isReprint: false,
    feedAccountingModel: deferredDebt ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT : undefined,
    recoveryYear: recoveryPeriod?.year ?? null,
    recoveryMonth: recoveryPeriod?.month ?? null,
    recoveryPeriodLabel: recoveryPeriod?.label ?? null,
    outstandingFeedDebt: totalCost,
  });

  const receiptSnapshot = {
    cooperativeName: cooperative.name,
    receiptNumber: purchaseReceiptNum,
    farmerName: farmer.name,
    farmerCode: farmer.farmer_code || farmer.code || '',
    items: receiptItems,
    total: totalCost,
    walletBalance: balanceAfter,
    paymentMethod,
    collectedBy: collectorName,
    issuedAt: purchaseTimestamp.toISOString(),
    transactionReference: purchaseId.toString(),
    feedAccountingModel: deferredDebt
      ? FEED_ACCOUNTING_MODELS.DEFERRED_DEBT
      : FEED_ACCOUNTING_MODELS.CASH_SALE,
    walletUnchanged: true,
    outstandingFeedDebt: deferredDebt ? totalCost : 0,
    recoveryPeriod: deferredDebt && recoveryPeriod
      ? {
          year: recoveryPeriod.year,
          month: recoveryPeriod.month,
          label: recoveryPeriod.label,
        }
      : null,
  };

  // Persist historical balance and receipt snapshots on all line items
  await Transaction.updateMany(
    { _id: { $in: transactions.map((t) => t._id) } },
    {
      $set: {
        wallet_balance_before: balanceBefore,
        wallet_balance_after: balanceAfter,
        purchaseId,
        receiptSnapshot,
      },
    },
    { session }
  );

  // Durable SMS intent on the first line item, using the same deterministic
  // OutboundSms idempotency key as queuePurchaseSms(). Retries/replays can
  // recover a pending intent without queueing a second farmer message.
  const firstTransaction = transactions[0];
  const feedSmsIntent = farmer.phone
    ? {
        status: 'pending',
        idempotency_key: `feed_purchase:${firstTransaction._id}`,
        recipient: farmer.phone,
        farmer_id: String(farmer._id),
        farmer_name: farmer.name || '',
        receipt_number: purchaseReceiptNum,
        transaction_id: String(firstTransaction._id),
        message: receipt.sms,
        metadata: {
          transactionId: String(firstTransaction._id),
          transactionIds: transactions.map((t) => String(t._id)),
          receiptNumber: purchaseReceiptNum,
          purchaseId: purchaseId.toString(),
          totalCost,
          paymentMethod,
          feedAccountingModel: receiptSnapshot.feedAccountingModel,
          recoveryPeriod: receiptSnapshot.recoveryPeriod,
          clientIdempotencyKey,
        },
      }
    : {
        status: 'not_requested',
        idempotency_key: null,
        receipt_number: purchaseReceiptNum,
        transaction_id: String(firstTransaction._id),
      };
  await Transaction.updateMany(
    { _id: firstTransaction._id },
    { $set: { sms_receipt_intent: feedSmsIntent } },
    { session }
  );
  firstTransaction.sms_receipt_intent = feedSmsIntent;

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
        feedAccountingModel: receiptSnapshot.feedAccountingModel,
        recoveryPeriod: receiptSnapshot.recoveryPeriod,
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
    walletUnchanged: true,
    receiptNum: purchaseReceiptNum,
    purchaseId: purchaseId.toString(),
    clientIdempotencyKey,
  });

  return {
    success: true,
    duplicate: false,
    reprint: false,
    transactionReference: purchaseId.toString(),
    feedPeriod,
    feedAccountingModel: receiptSnapshot.feedAccountingModel,
    businessDate: feedPeriod.businessDate,
    postedAt: purchaseTimestamp.toISOString(),
    recoveryAllocations: allocationSummary.allocations,
    feedDebt: {
      ...allocationSummary,
      accountingModel: receiptSnapshot.feedAccountingModel,
      outstandingAmount: deferredDebt ? allocationSummary.deferredOutstandingAmount : 0,
    },
    outstandingFeedDebt: deferredDebt ? allocationSummary.deferredOutstandingAmount : 0,
    farmerName: farmer.name,
    transactions,
    purchaseId: purchaseId.toString(),
    receiptNumber: purchaseReceiptNum,
    collectedBy: collectorName,
    totalCost,
    paymentMethod,
    balanceBefore,
    balanceAfter,
    walletUnchanged: true,
    paymentSummary: {
      method: paymentMethod,
      amount: totalCost,
      balanceAdjusted: false,
      walletUnchanged: true,
      newBalance: balanceAfter,
      outstandingFeedDebt: deferredDebt ? allocationSummary.deferredOutstandingAmount : 0,
      recoveryPeriod,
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
        feedAccountingModel: context.feedAccountingModel,
        recoveryPeriod: context.recoveryPeriod,
        clientIdempotencyKey: context.clientIdempotencyKey,
      },
    });

    const firstTransactionId = context.transactionIds?.[0];
    if (smsResult.queued) {
      if (firstTransactionId) {
        const jobId = smsResult.jobId ? String(smsResult.jobId) : null;
        await Transaction.updateMany(
          { _id: firstTransactionId, 'sms_receipt_intent.status': 'pending' },
          {
            $set: {
              'sms_receipt_intent.status': 'queued',
              'sms_receipt_intent.job_id': jobId,
              'sms_receipt_intent.queued_at': new Date().toISOString(),
              'sms_receipt_intent.last_error': null,
            },
          }
        );
      }
      logger.info('Feed SMS queued', {
        jobId: smsResult.jobId,
        phone: context.to,
        duplicate: !!smsResult.duplicate,
      });
    }
    return smsResult;
  } catch (smsError) {
    if (context.transactionIds?.[0]) {
      try {
        if (smsError.code === 'SMS_DISABLED') {
          await Transaction.updateMany(
            { _id: context.transactionIds[0], 'sms_receipt_intent.status': 'pending' },
            { $set: { 'sms_receipt_intent.status': 'disabled' } }
          );
        } else {
          await Transaction.updateMany(
            { _id: context.transactionIds[0], 'sms_receipt_intent.status': 'pending' },
            {
              $set: {
                'sms_receipt_intent.last_error': smsError.message || 'SMS queue failed',
                'sms_receipt_intent.last_attempt_at': new Date().toISOString(),
              },
            }
          );
        }
      } catch {
        // Intent status persistence is best-effort; the deterministic
        // OutboundSms key still suppresses duplicate sends.
      }
    }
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