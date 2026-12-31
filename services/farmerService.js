// services/farmerService.js
const mongoose = require('mongoose');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const Transaction = require('../models/transaction');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const logger = require('../utils/logger');
const transactionService = require('./transactionService');
const { WALLET_TYPES } = require('../models/ledgerTypes');
const { round2 } = require('./settlementMath');
const {
  summarizeFeedAllocations,
  formatSettlementPeriodLabel,
} = require('./feedDebtService');

// ─── Helpers ──────────────────────────────────────────────────────

/**
 * Convert a farmer document to a clean profile object (no Mongo IDs)
 */
const toProfile = (farmer) => ({
  id: farmer._id,
  farmerCode: farmer.farmer_code,
  name: farmer.name,
  phone: farmer.phone,
  location: farmer.location || '',
  active: farmer.isActive !== false,
  createdAt: farmer.createdAt,
  bankName: farmer.bankName || '',
  accountNumber: farmer.accountNumber || '',
});

/**
 * Get all farmer balances in one aggregation (no N+1)
 */
const getAllBalances = async (cooperativeId) => {
  const result = await Ledger.aggregate([
    {
      $match: {
        cooperativeId: new mongoose.Types.ObjectId(cooperativeId),
        type: { $in: WALLET_TYPES },
      },
    },
    { $sort: { postingSeq: -1, timestamp: -1, _id: -1 } },
    { $group: { _id: '$farmerId', balance: { $first: '$runningBalance' } } },
  ]);
  const map = new Map();
  for (const r of result) {
    map.set(r._id.toString(), r.balance);
  }
  return map;
};

/**
 * Get a single farmer's current balance from Ledger (fastest)
 */
const getBalanceForFarmer = async (farmerId, cooperativeId) => {
  const result = await Ledger.findOne({
    cooperativeId,
    farmerId,
    type: { $in: WALLET_TYPES },
  })
    .sort({ postingSeq: -1, timestamp: -1, _id: -1 })
    .lean();
  return result ? result.runningBalance : 0;
};

// ─── CRUD Operations ─────────────────────────────────────────────

const FARMER_WRITABLE_FIELDS = [
  'farmer_code',
  'name',
  'phone',
  'branch_id',
  'location',
  'isActive',
  'zoneId',
  'zoneName',
  'bankName',
  'accountNumber',
];

const createFarmer = async (data, cooperativeId) => {
  const farmerData = {};
  for (const key of FARMER_WRITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(data || {}, key)) {
      farmerData[key] = data[key];
    }
  }
  if (farmerData.farmer_code != null) {
    farmerData.farmer_code = String(farmerData.farmer_code).trim();
  }
  try {
    const farmer = await Farmer.create({
      ...farmerData,
      cooperativeId,
    });
    logger.info('Farmer created', { farmerCode: farmer.farmer_code, cooperativeId });
    return toProfile(farmer);
  } catch (error) {
    if (error.code === 11000) {
      const dup = new Error('Farmer code already exists in this cooperative');
      dup.statusCode = 409;
      throw dup;
    }
    throw error;
  }
};

const getFarmer = async (farmerId, cooperativeId) => {
  const farmer = await Farmer.findOne({ _id: farmerId, cooperativeId });
  if (!farmer) throw new Error('Farmer not found');
  return toProfile(farmer);
};

const getFarmerByCode = async (farmerCode, cooperativeId) => {
  const farmer = await Farmer.findOne({ farmer_code: farmerCode, cooperativeId });
  if (!farmer) throw new Error('Farmer not found');
  return toProfile(farmer);
};

const ALLOWED_UPDATE_FIELDS = [
  'name',
  'phone',
  'location',
  'branch_id',
  'farmer_code',
  'isActive',
  'zoneId',
  'zoneName',
  'bankName',
  'accountNumber',
];

const updateFarmer = async (farmerId, data, cooperativeId) => {
  const farmer = await Farmer.findOne({ _id: farmerId, cooperativeId });
  if (!farmer) throw new Error('Farmer not found');

  const safe = {};
  for (const key of ALLOWED_UPDATE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      safe[key] = data[key];
    }
  }

  // Keep account numbers as strings (preserve leading zeros)
  if (safe.accountNumber != null) {
    safe.accountNumber = String(safe.accountNumber).trim();
  }
  if (safe.bankName != null) {
    safe.bankName = String(safe.bankName).trim();
  }
  if (safe.farmer_code != null) {
    safe.farmer_code = String(safe.farmer_code).trim();
  }

  let updated;
  try {
    updated = await Farmer.findOneAndUpdate(
      { _id: farmerId, cooperativeId },
      { $set: safe },
      { new: true, runValidators: true }
    );
  } catch (error) {
    if (error.code === 11000) {
      const dup = new Error('Farmer code already exists in this cooperative');
      dup.statusCode = 409;
      throw dup;
    }
    throw error;
  }
  logger.info('Farmer updated', { farmerCode: updated.farmer_code, cooperativeId });
  return toProfile(updated);
};

const deleteFarmer = async (farmerId, cooperativeId) => {
  const farmer = await Farmer.findOne({ _id: farmerId, cooperativeId });
  if (!farmer) throw new Error('Farmer not found');

  // Preserve ledger/transaction history: deactivate instead of hard delete.
  farmer.isActive = false;
  await farmer.save();
  logger.info('Farmer deactivated', { farmerId, cooperativeId });
  return { message: 'Farmer deactivated successfully' };
};

// ─── List farmers with balances (ONE aggregation) ──────────────

const getAllFarmers = async (cooperativeId) => {
  const coopOid = new mongoose.Types.ObjectId(cooperativeId);
  const [farmers, balanceMap, allocations, milkActivity] = await Promise.all([
    Farmer.find({ cooperativeId })
      .sort({ createdAt: -1 })
      .lean(),
    getAllBalances(cooperativeId),
    typeof FeedRecoveryAllocation.find === 'function'
      ? FeedRecoveryAllocation.find({ cooperativeId: coopOid })
          .sort({ year: 1, month: 1, createdAt: 1 })
          .lean()
          .catch(() => [])
      : Promise.resolve([]),
    Transaction.aggregate([
      {
        $match: {
          cooperativeId: coopOid,
          type: 'milk',
          status: 'completed',
        },
      },
      {
        $group: {
          _id: '$farmer_id',
          lastCollectionDate: { $max: '$collectionDate' },
          lastCollectionAt: { $max: '$timestamp_server' },
        },
      },
    ]).catch(() => []),
  ]);

  const allocationsByFarmer = new Map();
  for (const allocation of allocations || []) {
    const key = String(allocation.farmerId);
    if (!allocationsByFarmer.has(key)) allocationsByFarmer.set(key, []);
    allocationsByFarmer.get(key).push(allocation);
  }
  const activityByFarmer = new Map();
  for (const row of milkActivity || []) {
    if (row?._id) activityByFarmer.set(String(row._id), row);
  }

  return farmers.map(f => {
    const balance = balanceMap.get(f._id.toString()) || 0;
    let status = 'SETTLED';
    if (balance > 0) status = 'PAYABLE';
    else if (balance < 0) status = 'OWES_COOPERATIVE';

    const allocationSummary = summarizeFeedAllocations(
      allocationsByFarmer.get(String(f._id)) || []
    );
    const activity = activityByFarmer.get(String(f._id)) || null;

    return {
      id: f._id, // ✅ Include ID for frontend
      farmerCode: f.farmer_code,
      name: f.name,
      phone: f.phone,
      location: f.location || '',
      zoneName: f.zoneName || '',
      branchId: f.branch_id || '',
      active: f.isActive !== false,
      currentBalance: balance,
      status,
      bankName: f.bankName || '',
      accountNumber: f.accountNumber || '',
      // Operational/account indicators kept compact; detail view has the
      // full audit, collection and feed-debt breakdown.
      outstandingFeedDebt: allocationSummary.deferredOutstandingAmount,
      feedDebtRecoveryPeriod: allocationSummary.nextRecoveryPeriod,
      feedDebtRecovered: allocationSummary.deferredRecoveredAmount,
      lastCollectionDate: activity?.lastCollectionDate || null,
      lastCollectionAt: activity?.lastCollectionAt || null,
    };
  });
};

// ─── Get single farmer's balance ────────────────────────────────

const getBalance = async (farmerId, cooperativeId) => {
  if (!farmerId) throw new Error('Farmer ID is required');

  const farmer = await Farmer.findOne({ _id: farmerId, cooperativeId });
  if (!farmer) throw new Error('Farmer not found');

  const balance = await getBalanceForFarmer(farmerId, cooperativeId);
  let status = 'SETTLED';
  if (balance > 0) status = 'PAYABLE';
  else if (balance < 0) status = 'OWES_COOPERATIVE';

  // Get lifetime metrics (from transactionService)
  const history = await transactionService.getFarmerHistory(
    farmer.farmer_code,
    1,
    cooperativeId
  );

  const summary = history.summary || {};

  return {
    farmerCode: farmer.farmer_code,
    farmerName: farmer.name,
    currentBalance: balance,
    status,
    milkIncome: summary.milkIncome || 0,
    feedCost: summary.feedCost || 0,
    lifetimeLitres: summary.lifetimeLitres || 0,
    netEarnings: summary.netEarnings || 0,
    outstandingFeedDebt: summary.deferredFeedDebtOutstanding || 0,
    feedDebtRecoveryPeriod: summary.feedRecoveryPeriod || null,
  };
};

/**
 * Farmer history for API — delegates to transactionService (Ledger = money source).
 * Maps result into the shape the Farmers UI expects.
 */
const getFarmerHistory = async (farmerId, cooperativeId, options = {}) => {
  if (!farmerId) throw new Error('Farmer ID is required');

  const {
    startDate = null,
    endDate = null,
    limit = 100,
  } = options;

  const farmer = await Farmer.findOne({ _id: farmerId, cooperativeId });
  if (!farmer) throw new Error('Farmer not found');

  const raw = await transactionService.getFarmerHistory(farmer.farmer_code, {
    limit,
    startDate,
    endDate,
    cooperativeId,
  });

  if (raw.error) throw new Error(raw.error);

  const summary = raw.summary || {};
  const ledgerHistory = (raw.ledgerHistory || []).map((entry) => ({
    id: entry.id,
    date: entry.date,
    type: entry.type,
    label: entry.label || entry.type,
    amount: entry.amount,
    balanceAfter: entry.balanceAfter,
    description: entry.description || '',
    reference: entry.reference || '',
    isCredit: entry.amount > 0,
  }));

  const rawFeedDebt = raw.feedDebt || {
    allocatedAmount: 0,
    recoveredAmount: 0,
    reversedAmount: 0,
    outstandingAmount: 0,
    recoveryPeriod: null,
    allocations: [],
  };
  // Outstanding feed debt shown to operators is deferred-debt only. Legacy
  // wallet-debit feed purchases already reduced the wallet; their allocation
  // and recovery counts remain available as legacy* fields for audit.
  const feedDebt = {
    ...rawFeedDebt,
    allocatedAmount: rawFeedDebt.deferredAllocatedAmount ?? 0,
    recoveredAmount: rawFeedDebt.deferredRecoveredAmount ?? 0,
    reversedAmount: rawFeedDebt.deferredReversedAmount ?? 0,
    outstandingAmount: rawFeedDebt.deferredOutstandingAmount ?? 0,
    legacyAllocatedAmount: rawFeedDebt.legacyAllocatedAmount ?? 0,
    legacyRecoveredAmount: rawFeedDebt.legacyRecoveredAmount ?? 0,
  };
  const profile = {
    id: farmer._id,
    farmerCode: farmer.farmer_code,
    name: farmer.name,
    phone: farmer.phone,
    location: farmer.location || '',
    zoneName: farmer.zoneName || '',
    branchId: farmer.branch_id || '',
    active: farmer.isActive !== false,
    createdAt: farmer.createdAt || null,
    bankName: farmer.bankName || '',
    accountNumber: farmer.accountNumber || '',
    registration: {
      farmerCode: farmer.farmer_code,
      branchId: farmer.branch_id || '',
      zoneName: farmer.zoneName || '',
      location: farmer.location || '',
      createdAt: farmer.createdAt || null,
    },
  };

  return {
    profile,
    identity: profile,
    financial: {
      currentBalance: summary.currentBalance || 0,
      status: summary.status || 'SETTLED',
      lifetimeMilkIncome: summary.milkIncome || 0,
      lifetimeFeedCost: summary.feedCost || 0,
      lifetimeDeductions: summary.lifetimeDeductions || 0,
      lifetimeBonuses: summary.bonuses || 0,
      lifetimeNet: summary.netEarnings || 0,
      monthMilkIncome: summary.monthMilkIncome || 0,
      monthFeedCost: summary.monthFeedCost || 0,
      monthDeductions: summary.monthDeductions || 0,
      monthBonuses: summary.monthBonuses || 0,
      monthNet: summary.monthNet || 0,
      periodMilkIncome: summary.periodMilkIncome || 0,
      periodCredits: summary.periodCredits || 0,
      periodDebits: summary.periodDebits || 0,
      totalFeedPurchases: summary.feedPurchaseTotal || 0,
      totalFeedWalletDebits: summary.feedWalletDebits || 0,
      totalSettlements: summary.settlementDeductions || 0,
      netEarnings: summary.netEarnings || 0,
      feedDebtAllocated: feedDebt.allocatedAmount || 0,
      feedDebtRecovered: feedDebt.recoveredAmount || 0,
      feedDebtReversed: feedDebt.reversedAmount || 0,
      outstandingFeedDebt: feedDebt.outstandingAmount || 0,
      feedRecoveryPeriod: feedDebt.recoveryPeriod || null,
      milkIncome: summary.milkIncome || 0,
      deductions: summary.lifetimeDeductions || 0,
      adjustments: raw.summary?.adjustments || {},
      payouts: raw.summary?.payouts || {},
      wallet: {
        balance: summary.currentBalance || 0,
        status: summary.status || 'SETTLED',
      },
    },
    production: {
      lifetimeLitres: summary.lifetimeLitres || 0,
      lifetimeDeliveries: summary.deliveries || 0,
      deliveries: summary.deliveries || 0,
      averageLitresPerDelivery: summary.averageLitresPerDelivery || 0,
      firstDelivery: summary.firstDelivery,
      lastDelivery: summary.lastDelivery,
      monthLitres: summary.monthLitres || 0,
      monthYear: summary.monthYear,
      monthNumber: summary.monthNumber,
      periodLitres: summary.periodLitres,
    },
    period: raw.period || {
      startDate: startDate || null,
      endDate: endDate || null,
    },
    wallet: raw.wallet || {
      balance: summary.currentBalance || 0,
      status: summary.status || 'SETTLED',
      statement: raw.statement || {},
      ledgerHistory,
    },
    statement: raw.statement || { credits: 0, debits: 0, closingBalance: summary.currentBalance || 0 },
    ledgerHistory,
    feedDebt: {
      ...feedDebt,
      allocations: Array.isArray(feedDebt.allocations) ? feedDebt.allocations : [],
    },
    feedPurchases: raw.feedPurchases || [],
    milkCollections: raw.milkCollections || [],
    audit: raw.audit || {
      generatedAt: new Date().toISOString(),
      transactionCount: 0,
      feedPurchaseCount: 0,
      milkCollectionCount: 0,
      recorders: [],
      devices: [],
      entries: [],
    },
    summary: raw.summary || {},
    transactions: raw.transactions || [],
    feedAccountingModelNote: raw.feedAccountingModelNote,
  };
};

/**
 * Farmers list for Excel export (same data as getAllFarmers, sorted by code).
 */
const getFarmersForExport = async (cooperativeId) => {
  const farmers = await getAllFarmers(cooperativeId);
  return farmers.sort((a, b) =>
    String(a.farmerCode || '').localeCompare(String(b.farmerCode || ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    })
  );
};

module.exports = {
  createFarmer,
  getFarmer,
  getFarmerByCode,
  updateFarmer,
  deleteFarmer,
  getAllFarmers,
  getFarmersForExport,
  getBalance,
  getFarmerHistory,
};