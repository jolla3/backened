const mongoose = require('mongoose');
const Transaction = require('../models/transaction');
const Inventory = require('../models/inventory');
const logger = require('../utils/logger');

const getTopFeedProducts = async (limit = 5, cooperativeId) => {
  const coopObjectId = new mongoose.Types.ObjectId(cooperativeId);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000);

  const topProducts = await Transaction.aggregate([
    {
      $match: {
        type: 'feed',
        status: 'completed',
        cooperativeId: coopObjectId,
        timestamp_server: { $gte: thirtyDaysAgo },
        product_id: { $exists: true, $ne: null },
      },
    },
    {
      $group: {
        _id: '$product_id',
        totalQuantity: { $sum: '$quantity' },
        totalCost: { $sum: '$cost' },
        transactionCount: { $sum: 1 },
      },
    },
    {
      $lookup: {
        from: 'inventories',
        localField: '_id',
        foreignField: '_id',
        as: 'product',
      },
    },
    { $unwind: '$product' },
    {
      $project: {
        productId: '$_id',
        productName: '$product.name',
        category: '$product.category',
        totalQuantity: 1,
        totalCost: 1,
        transactionCount: 1,
        avgCostPerUnit: {
          $round: [
            { $cond: [{ $gt: ['$totalQuantity', 0] }, { $divide: ['$totalCost', '$totalQuantity'] }, 0] },
            2,
          ],
        },
      },
    },
    { $sort: { totalCost: -1 } },
    { $limit: limit },
  ]);

  return topProducts;
};

const getFeedStockRisk = async (cooperativeId) => {
  const coopObjectId = new mongoose.Types.ObjectId(cooperativeId);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000);

  // One aggregation for all products instead of a query per product.
  const products = await Inventory.aggregate([
    {
      $match: {
        category: 'Feed',
        cooperativeId: coopObjectId,
        deleted: { $ne: true },
        stock: { $gte: 0 },
      },
    },
    {
      $lookup: {
        from: 'transactions',
        let: { productId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$product_id', '$$productId'] },
                  { $eq: ['$cooperativeId', coopObjectId] },
                  { $eq: ['$type', 'feed'] },
                  { $eq: ['$status', 'completed'] },
                  { $gte: ['$timestamp_server', thirtyDaysAgo] },
                ],
              },
            },
          },
          { $group: { _id: null, totalQuantity: { $sum: '$quantity' } } },
        ],
        as: 'sales',
      },
    },
    {
      $project: {
        productId: '$_id',
        productName: '$name',
        currentStock: '$stock',
        threshold: 1,
        totalQuantity: { $ifNull: [{ $first: '$sales.totalQuantity' }, 0] },
      },
    },
  ]);

  return products
    .map((product) => {
      const avgDailySales = (product.totalQuantity || 0) / 30;
      const daysUntilStockout =
        avgDailySales > 0 ? Math.floor(product.currentStock / avgDailySales) : Infinity;

      let riskLevel = 'low';
      if (daysUntilStockout <= 7) riskLevel = 'critical';
      else if (daysUntilStockout <= 14) riskLevel = 'high';
      else if (daysUntilStockout <= 30) riskLevel = 'medium';

      return {
        productId: product.productId,
        productName: product.productName,
        currentStock: product.currentStock,
        threshold: product.threshold,
        avgDailySales: parseFloat(avgDailySales.toFixed(2)),
        daysUntilStockout: daysUntilStockout === Infinity ? 999 : daysUntilStockout,
        riskLevel,
      };
    })
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);
};

const getFeedSalesTrends = async (period = 'daily', cooperativeId) => {
  const coopObjectId = new mongoose.Types.ObjectId(cooperativeId);

  if (!['daily', 'weekly', 'monthly'].includes(period)) {
    throw new Error('Invalid period. Use daily, weekly, or monthly.');
  }

  const now = new Date();
  const startDate = new Date(now);

  if (period === 'daily') {
    startDate.setUTCHours(0, 0, 0, 0);
  } else if (period === 'weekly') {
    startDate.setUTCDate(startDate.getUTCDate() - 7);
  } else {
    startDate.setUTCMonth(startDate.getUTCMonth() - 1);
  }

  const format = period === 'monthly' ? '%Y-%m' : '%Y-%m-%d';

  const trends = await Transaction.aggregate([
    {
      $match: {
        type: 'feed',
        status: 'completed',
        cooperativeId: coopObjectId,
        timestamp_server: { $gte: startDate },
      },
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format,
            date: '$timestamp_server',
            timezone: 'Africa/Nairobi',
          },
        },
        totalQuantity: { $sum: '$quantity' },
        totalCost: { $sum: '$cost' },
        transactionCount: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Real period-over-period comparison rather than a fixed placeholder.
  const first = trends[0]?.totalQuantity || 0;
  const last = trends[trends.length - 1]?.totalQuantity || 0;
  const percentChange = first > 0 ? ((last - first) / first) * 100 : (last > 0 ? 100 : 0);
  const trend = percentChange > 0 ? 'UP' : percentChange < 0 ? 'DOWN' : 'STABLE';

  return {
    period,
    series: trends,
    trend,
    percentChange: Number(percentChange.toFixed(1)),
  };
};

module.exports = {
  getTopFeedProducts,
  getFeedStockRisk,
  getFeedSalesTrends,
};
