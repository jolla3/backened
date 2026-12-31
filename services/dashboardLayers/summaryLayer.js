// services/dashboardLayers/summaryLayer.js
const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const Farmer = require('../../models/farmer');
const Porter = require('../../models/porter');
const Device = require('../../models/device');
const Cooperative = require('../../models/cooperative');
const Ledger = require('../../models/ledger');
const Inventory = require('../../models/inventory');
const Settlement = require('../../models/settlement');
const logger = require('../../utils/logger');
const { WALLET_TYPES } = require('../../models/ledgerTypes');
const { getKenyaDateString, isValidDateString, parseKenyaDate } = require('../../utils/dateUtils');

const getSummary = async (cooperativeId) => {
  try {
    const cooperative = await Cooperative.findById(cooperativeId);
    if (!cooperative) throw new Error('Cooperative not found');

    // ─── Business dates (Kenya time) ────────────────────────────
    const now = new Date();
    const todayStr = getKenyaDateString(now);
    const yesterdayStr = getKenyaDateString(new Date(now.getTime() - 86400000));
    
    // Current calendar month start
    const kenyaYear = Number(
      new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', year: 'numeric' }).format(now)
    );
    const kenyaMonth = Number(
      new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', month: '2-digit' }).format(now)
    );
    const currentMonthStart = `${kenyaYear}-${String(kenyaMonth).padStart(2, '0')}-01`;
    const currentMonthEnd = todayStr; // up to today (could include future days, but only up to today)

    // Rolling 7 days
    const lastWeekDate = new Date(now);
    lastWeekDate.setDate(lastWeekDate.getDate() - 7);
    const lastWeekStr = getKenyaDateString(lastWeekDate);

    // ─── 1. Milk volumes (only completed transactions) ──────────
    const milkVolumes = await Transaction.aggregate([
      {
        $match: {
          type: 'milk',
          cooperativeId: cooperative._id,
          status: 'completed',
          collectionDate: { $gte: currentMonthStart }, // enough for month queries
        },
      },
      {
        $facet: {
          today: [
            { $match: { collectionDate: todayStr } },
            { $group: { _id: null, totalLitres: { $sum: '$litres' } } },
          ],
          yesterday: [
            { $match: { collectionDate: yesterdayStr } },
            { $group: { _id: null, totalLitres: { $sum: '$litres' } } },
          ],
          week: [
            { $match: { collectionDate: { $gte: lastWeekStr } } },
            { $group: { _id: null, totalLitres: { $sum: '$litres' } } },
          ],
          month: [
            { $match: { collectionDate: { $gte: currentMonthStart } } },
            { $group: { _id: null, totalLitres: { $sum: '$litres' } } },
          ],
          bestDay: [
            { $match: { collectionDate: { $gte: currentMonthStart } } },
            { $group: { _id: '$collectionDate', totalLitres: { $sum: '$litres' } } },
            { $sort: { totalLitres: -1 } },
            { $limit: 1 },
          ],
        },
      },
    ]);

    const result = milkVolumes[0] || {};
    const todayLitres = result.today?.[0]?.totalLitres || 0;
    const yesterdayLitres = result.yesterday?.[0]?.totalLitres || 0;
    const weekLitres = result.week?.[0]?.totalLitres || 0;
    const monthLitres = result.month?.[0]?.totalLitres || 0;
    const bestDayThisMonth = result.bestDay?.[0]?.totalLitres || 0;

    // ─── 2. Active farmers & porters (based on collection date) ──
    const [activeFarmerIds, activePorterIds] = await Promise.all([
      Transaction.distinct('farmer_id', {
        cooperativeId: cooperative._id,
        type: 'milk',
        status: 'completed',
        collectionDate: todayStr,
      }),
      Transaction.distinct('porter_id', {
        cooperativeId: cooperative._id,
        type: 'milk',
        status: 'completed',
        collectionDate: todayStr,
      }),
    ]);
    const activeFarmersToday = activeFarmerIds.length;
    const activePortersToday = activePorterIds.length;

    // ─── 3. Today's completed milk transactions ──────────────────
    const transactionsToday = await Transaction.countDocuments({
      cooperativeId: cooperative._id,
      type: 'milk',
      status: 'completed',
      collectionDate: todayStr,
    });

    // ─── 4. Total farmers, porters, devices ──────────────────────
    const [totalFarmers, totalPorters, totalDevices, farmers] = await Promise.all([
      Farmer.countDocuments({ cooperativeId: cooperative._id }),
      Porter.countDocuments({ cooperativeId: cooperative._id, isActive: true }),
      Device.countDocuments({
        cooperativeId: cooperative._id,
        approved: true,
        revoked: false,
      }),
      Farmer.find({ cooperativeId: cooperative._id }).select('branch_id').lean(),
    ]);

    const branches = new Set(farmers.map(f => f.branch_id || 'main'));
    const activeBranches = branches.size;

    // ─── 5. Financial from Ledger (uses server timestamp for audit) ──
    const [latestBalances, todayLedger, feedRevenue, pendingSettlements, openSettlementAgg] = await Promise.all([
      Ledger.aggregate([
        { $match: { cooperativeId: cooperative._id, type: { $in: WALLET_TYPES } } },
        { $sort: { postingSeq: -1, timestamp: -1, _id: -1 } },
        { $group: { _id: '$farmerId', runningBalance: { $first: '$runningBalance' } } },
      ]),
      Ledger.aggregate([
        {
          $match: {
            cooperativeId: cooperative._id,
            // Kenya calendar day start (not server-local midnight)
            timestamp: { $gte: parseKenyaDate(todayStr) },
          },
        },
        {
          $group: {
            _id: '$type',
            total: { $sum: '$amount' },
          },
        },
      ]),
      // Feed revenue based on business date (collectionDate)
      Transaction.aggregate([
        {
          $match: {
            type: 'feed',
            cooperativeId: cooperative._id,
            status: 'completed',
            collectionDate: { $gte: currentMonthStart },
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: '$cost' },
            quantity: { $sum: '$quantity' },
            count: { $sum: 1 },
          },
        },
      ]),
      Settlement.countDocuments({
        cooperativeId: cooperative._id,
        status: { $in: ['GENERATED', 'MISMATCH', 'OVERRIDE_REQUESTED'] },
      }),
      Settlement.aggregate([
        {
          $match: {
            cooperativeId: cooperative._id,
            status: { $in: ['GENERATED', 'MISMATCH', 'OVERRIDE_REQUESTED'] },
          },
        },
        {
          $group: {
            _id: null,
            totalPayable: {
              $sum: {
                $ifNull: [
                  '$amountPayable',
                  { $ifNull: ['$totalPayable', { $ifNull: ['$payableToFarmer', 0] }] },
                ],
              },
            },
          },
        },
      ]),
    ]);

    let farmerPayable = 0;   // positive balances: coop owes farmer
    let farmerDebt = 0;      // negative balances: farmer owes coop
    let farmersToPay = 0;
    let farmersInDebt = 0;

    for (const entry of latestBalances) {
      const bal = entry.runningBalance || 0;
      if (bal > 0) {
        farmerPayable += bal;
        farmersToPay++;
      } else if (bal < 0) {
        farmerDebt += Math.abs(bal);
        farmersInDebt++;
      }
    }

    const netPayable = farmerPayable - farmerDebt;
    const openSettlementPayable = Math.round(openSettlementAgg?.[0]?.totalPayable || 0);


    // ─── Today's ledger movements (server timestamp) ────────────
    // Note: Ledger.amount is negative for debits, positive for credits,
    // so summing is mathematically correct for net movement.
    const milkCreditsToday = todayLedger.find(l => l._id === 'MILK_CREDIT')?.total || 0;
    // Legacy FEED_DEBIT rows only: deferred feed debt never posts a wallet
    // movement, so it is intentionally excluded from today's net wallet change.
    const legacyFeedWalletDebitsToday = todayLedger.find(l => l._id === 'FEED_DEBIT')?.total || 0;
    const feedDebitsToday = legacyFeedWalletDebitsToday;
    const settlementDebitsToday = (todayLedger.find(l => l._id === 'SETTLEMENT')?.total || 0)
      + (todayLedger.find(l => l._id === 'SETTLEMENT_DEBIT')?.total || 0);
    const netWalletMovementToday = milkCreditsToday + feedDebitsToday + settlementDebitsToday;

    // ─── 6. Averages ──────────────────────────────────────────────
    const avgPerActiveFarmer = activeFarmersToday > 0 ? Math.round(todayLitres / activeFarmersToday) : 0;
    const avgPerTransaction = transactionsToday > 0 ? Math.round(todayLitres / transactionsToday) : 0;

    // ─── 7. Trend ──────────────────────────────────────────────────
    const milkChange = yesterdayLitres > 0
      ? Math.round(((todayLitres - yesterdayLitres) / yesterdayLitres) * 100 * 10) / 10
      : null;
    let trend = 'stable';
    if (milkChange !== null) {
      if (milkChange > 5) trend = 'up';
      else if (milkChange < -5) trend = 'down';
    }

    // ─── 8. Participation ──────────────────────────────────────────
    const participation = totalFarmers > 0 ? Math.round((activeFarmersToday / totalFarmers) * 100 * 10) / 10 : 0;

    // ─── 9. Production ─────────────────────────────────────────────
    const litresPerPorter = activePortersToday > 0 ? Math.round(todayLitres / activePortersToday) : 0;

    // ─── 10. Alerts ─────────────────────────────────────────────────
    const feedRevenueMonth = feedRevenue[0]?.total || 0;
    const feedQuantityMonth = feedRevenue[0]?.quantity || 0;
    const feedTransactionsMonth = feedRevenue[0]?.count || 0;
    const alerts = {};

    // Production alert
    if (milkChange !== null && milkChange < -20) {
      alerts.production = {
        status: 'warning',
        message: `Milk collection dropped ${Math.abs(milkChange)}% from yesterday`,
      };
    } else {
      alerts.production = { status: 'ok', message: 'Milk collection is stable' };
    }

    // Cash alert — open settlement work or material positive wallets
    if (pendingSettlements > 0 || openSettlementPayable > 0) {
      alerts.cash = {
        status: 'warning',
        message: `KES ${(openSettlementPayable || farmerPayable).toLocaleString()} open for settlement (${pendingSettlements} farmer row(s))`,
      };
    } else if (farmerPayable > 0) {
      alerts.cash = {
        status: 'ok',
        message: `KES ${farmerPayable.toLocaleString()} current positive farmer wallets (no open settlement batch rows)`,
      };
    } else {
      alerts.cash = { status: 'ok', message: 'Cash position is healthy' };
    }

    // Inventory alert
    const lowStockCount = await Inventory.countDocuments({
      cooperativeId: cooperative._id,
      stock: { $lt: 5 },
    });
    if (lowStockCount > 0) {
      alerts.inventory = {
        status: 'warning',
        message: `${lowStockCount} products below minimum stock`,
      };
    } else {
      alerts.inventory = { status: 'ok', message: 'Inventory levels are healthy' };
    }

    // ─── 11. Settlement status ──────────────────────────────────
    const settlementStatus = pendingSettlements > 0 ? 'pending' : 'cleared';

    // ─── 12. Executive summary ──────────────────────────────────
    let status = 'Good';
    let headline = 'Business operating normally.';

    if (alerts.production.status === 'warning' && alerts.cash.status === 'warning') {
      status = 'Warning';
      headline = 'Milk collection dropped significantly today while cash requirements remain high.';
    } else if (alerts.production.status === 'warning') {
      status = 'Fair';
      headline = 'Milk collection dropped today. Monitor farmer activity.';
    } else if (alerts.cash.status === 'warning') {
      status = 'Fair';
      headline = 'Cash requirements are elevated. Plan settlements carefully.';
    }

    // ─── 13. KPI block ──────────────────────────────────────────
    // Prefer unsettled settlement rows; fall back to current positive wallets
    const expectedSettlement = openSettlementPayable > 0
      ? openSettlementPayable
      : Math.round(farmerPayable);

    const kpi = {
      milkCollected: Math.round(todayLitres),
      expectedSettlement,
      activeFarmers: activeFarmersToday,
      healthScore: status === 'Good' ? 85 : status === 'Fair' ? 70 : 50,
    };

    // ─── 14. Assemble response ──────────────────────────────────
    return {
      milk: {
        today: Math.round(todayLitres),
        yesterday: Math.round(yesterdayLitres),
        week: Math.round(weekLitres),
        month: Math.round(monthLitres),
        trend,
        change: milkChange,
        averagePerActiveFarmer: avgPerActiveFarmer,
        averagePerTransaction: avgPerTransaction,
        bestDayThisMonth: Math.round(bestDayThisMonth),
      },
      finance: {
        farmerPayable: Math.round(farmerPayable),
        farmerDebt: Math.round(farmerDebt),
        netPayable: Math.round(netPayable),
        farmersToPay,
        farmersInDebt,
        netWalletMovementToday: Math.round(netWalletMovementToday),
        legacyFeedWalletDebitsToday: Math.round(legacyFeedWalletDebitsToday),
        settlementStatus,
      },
      operations: {
        totalFarmers,
        activeFarmersToday,
        participation,
        activePortersToday,
        activeDevices: totalDevices,
        transactionsToday,
        activeBranches,
      },
      production: {
        litresPerTransaction: avgPerTransaction,
        averageLitresPerActiveFarmer: avgPerActiveFarmer,
        litresPerPorter,
      },
      feed: {
        monthRevenue: Math.round(feedRevenueMonth),
        monthQuantity: Math.round(feedQuantityMonth * 100) / 100,
        monthTransactions: feedTransactionsMonth,
      },
      settlements: {
        openCount: pendingSettlements,
        openPayable: openSettlementPayable,
        expectedSettlement,
        status: settlementStatus,
      },
      inventory: {
        lowStockCount,
      },
      alerts,
      kpi,
      summary: { status, headline },
    };
  } catch (error) {
    logger.error('Summary failed', { error: error.message, coopId: cooperativeId });
    // Return a degraded response instead of hiding the failure
    return {
      ...getDefaultSummary(),
      degraded: true,
      layerError: error.message,
      summary: {
        status: 'Unavailable',
        headline: 'Dashboard data could not be loaded. Please check your connection.',
      },
    };
  }
};

const getDefaultSummary = () => ({
  milk: {
    today: 0,
    yesterday: 0,
    week: 0,
    month: 0,
    trend: 'stable',
    change: null,
    averagePerActiveFarmer: 0,
    averagePerTransaction: 0,
    bestDayThisMonth: 0,
  },
  finance: {
    farmerPayable: 0,
    farmerDebt: 0,
    netPayable: 0,
    farmersToPay: 0,
    farmersInDebt: 0,
    legacyFeedWalletDebitsToday: 0,
    netWalletMovementToday: 0,
    settlementStatus: 'unknown',
  },
  operations: {
    totalFarmers: 0,
    activeFarmersToday: 0,
    participation: 0,
    activePortersToday: 0,
    activeDevices: 0,
    transactionsToday: 0,
    activeBranches: 0,
  },
  production: {
    litresPerTransaction: 0,
    averageLitresPerActiveFarmer: 0,
    litresPerPorter: 0,
  },
  feed: {
    monthRevenue: 0,
    monthQuantity: 0,
    monthTransactions: 0,
  },
  settlements: {
    openCount: 0,
    openPayable: 0,
    expectedSettlement: 0,
    status: 'unknown',
  },
  inventory: {
    lowStockCount: 0,
  },
  alerts: {
    production: { status: 'ok', message: 'No production alerts' },
    cash: { status: 'ok', message: 'Cash position is healthy' },
    inventory: { status: 'ok', message: 'Inventory levels are healthy' },
  },
  kpi: {
    milkCollected: 0,
    expectedSettlement: 0,
    activeFarmers: 0,
    healthScore: 0,
  },
  summary: {
    status: 'Unknown',
    headline: 'No data available',
  },
});

module.exports = { getSummary };