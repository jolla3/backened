const Inventory = require('../models/inventory');
const Transaction = require('../models/transaction');
const Cooperative = require('../models/cooperative');
const logger = require('../utils/logger');

const getInventoryVelocity = async (cooperativeId) => {
  try {
    const cooperative = await Cooperative.findById(cooperativeId);
    if (!cooperative) throw new Error('Cooperative not found');

    const products = await Inventory.find({
      category: 'Feed',
      cooperativeId: cooperative._id,
      deleted: { $ne: true },
      stock: { $gte: 0 },
    }).sort({ name: 1 }).lean();

    if (products.length === 0) return [];

    const now = Date.now();
    const thirtyDaysAgo = new Date(now - 30 * 86400000);
    const sevenDaysAgo = new Date(now - 7 * 86400000);
    const fourteenDaysAgo = new Date(now - 14 * 86400000);

    // Single aggregation for the whole catalogue instead of one query per product.
    const sales = await Transaction.aggregate([
      {
        $match: {
          type: 'feed',
          status: 'completed',
          cooperativeId: cooperative._id,
          product_id: { $in: products.map((p) => p._id) },
          timestamp_server: { $gte: thirtyDaysAgo },
        },
      },
      {
        $group: {
          _id: '$product_id',
          totalQty30: {
            $sum: {
              $cond: [{ $gte: ['$timestamp_server', thirtyDaysAgo] }, { $ifNull: ['$quantity', 0] }, 0],
            },
          },
          currentQty: {
            $sum: {
              $cond: [{ $gte: ['$timestamp_server', sevenDaysAgo] }, { $ifNull: ['$quantity', 0] }, 0],
            },
          },
          previousQty: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $gte: ['$timestamp_server', fourteenDaysAgo] },
                    { $lt: ['$timestamp_server', sevenDaysAgo] },
                  ],
                },
                { $ifNull: ['$quantity', 0] },
                0,
              ],
            },
          },
        },
      },
    ]);

    const byProduct = new Map(sales.map((row) => [String(row._id), row]));

    const velocity = products.map((product) => {
      const row = byProduct.get(String(product._id)) || {};
      const totalQty = row.totalQty30 || 0;
      const avgDailySales = totalQty / 30;
      const daysUntilStockout =
        avgDailySales > 0 ? Math.floor(product.stock / avgDailySales) : Infinity;

      let urgency = 'LOW';
      if (avgDailySales > 0) {
        if (daysUntilStockout <= 3) urgency = 'CRITICAL';
        else if (daysUntilStockout <= 7) urgency = 'URGENT';
        else if (daysUntilStockout <= 14) urgency = 'MEDIUM';
      }

      const previousQty = row.previousQty || 0;
      const currentQty = row.currentQty || 0;
      const percentChange =
        previousQty > 0
          ? ((currentQty - previousQty) / previousQty) * 100
          : currentQty > 0
            ? 100
            : 0;
      const trend =
        percentChange > 5 ? 'UP' : percentChange < -5 ? 'DOWN' : avgDailySales > 0 ? 'STABLE' : 'NONE';

      return {
        _id: product._id,
        product: product.name,
        currentStock: product.stock,
        threshold: product.threshold,
        soldPerWeek: Math.round(avgDailySales * 7),
        avgDailySales: Math.round(avgDailySales),
        daysUntilStockout: daysUntilStockout === Infinity ? 'N/A' : daysUntilStockout,
        urgency,
        restockBy:
          daysUntilStockout <= 14 && daysUntilStockout !== Infinity
            ? new Date(now + daysUntilStockout * 86400000).toISOString().split('T')[0]
            : null,
        trend,
        percentChange: `${percentChange > 0 ? '+' : ''}${percentChange.toFixed(1)}%`,
      };
    });

    return velocity.sort((a, b) => {
      const aDays = a.daysUntilStockout === 'N/A' ? Infinity : parseInt(a.daysUntilStockout, 10);
      const bDays = b.daysUntilStockout === 'N/A' ? Infinity : parseInt(b.daysUntilStockout, 10);
      return aDays - bDays;
    });
  } catch (error) {
    logger.error('InventoryVelocity failed', { error: error.message, cooperativeId });
    return [];
  }
};

module.exports = { getInventoryVelocity };
