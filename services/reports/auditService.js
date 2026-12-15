const mongoose = require('mongoose');
const Transaction = require('../../models/transaction');
const Farmer = require('../../models/farmer');
const Ledger = require('../../models/ledger');
const Settlement = require('../../models/settlement');
const { getPeriodBounds } = require('../settlementMath');

const fetchAuditData = async (year, month, cooperativeId) => {
  const { periodStart: startDate, nextPeriodStart } = getPeriodBounds(year, month);
  const periodRange = { $gte: startDate, $lt: nextPeriodStart };
  const coopId = new mongoose.Types.ObjectId(cooperativeId);

  const [txCount, ledgerCount, settlementCount, farmerCount] = await Promise.all([
    Transaction.countDocuments({ cooperativeId: coopId, timestamp_server: periodRange }),
    Ledger.countDocuments({ cooperativeId: coopId, timestamp: periodRange }),
    Settlement.countDocuments({
      cooperativeId: coopId,
      $or: [
        { year: Number(year), month: Number(month) },
        { periodStart: periodRange },
      ],
    }),
    Farmer.countDocuments({ cooperativeId: coopId, isActive: true })
  ]);

  const exceptions = [];
  const ledgerInPeriod = { ...periodRange };

  // Exceptions are scoped to the reported month so historic anomalies are not
  // presented as if they occurred during this period.
  const orphanMilkCredits = await Ledger.countDocuments({
    cooperativeId: coopId,
    type: 'MILK_CREDIT',
    timestamp: ledgerInPeriod,
    transactionId: { $exists: false }
  });
  if (orphanMilkCredits > 0) {
    exceptions.push({
      type: 'milk_credit_orphan',
      count: orphanMilkCredits,
      details: 'MILK_CREDIT ledger entries without transaction reference'
    });
  }

  // Orphan SETTLEMENT_DEBIT without settlement
  const orphanSettlementDebits = await Ledger.countDocuments({
    cooperativeId: coopId,
    type: 'SETTLEMENT_DEBIT',
    timestamp: ledgerInPeriod,
    settlementId: { $exists: false }
  });
  if (orphanSettlementDebits > 0) {
    exceptions.push({
      type: 'settlement_debit_orphan',
      count: orphanSettlementDebits,
      details: 'SETTLEMENT_DEBIT ledger entries without settlement reference'
    });
  }

  // Orphan FEED_DEBIT without transaction
  const orphanFeedDebits = await Ledger.countDocuments({
    cooperativeId: coopId,
    type: 'FEED_DEBIT',
    timestamp: ledgerInPeriod,
    transactionId: { $exists: false }
  });
  if (orphanFeedDebits > 0) {
    exceptions.push({
      type: 'feed_debit_orphan',
      count: orphanFeedDebits,
      details: 'FEED_DEBIT ledger entries without transaction reference'
    });
  }

  // Orphan FEED_CASH_SALE without transaction
  const orphanFeedCashSales = await Ledger.countDocuments({
    cooperativeId: coopId,
    type: 'FEED_CASH_SALE',
    timestamp: ledgerInPeriod,
    transactionId: { $exists: false }
  });
  if (orphanFeedCashSales > 0) {
    exceptions.push({
      type: 'feed_cash_sale_orphan',
      count: orphanFeedCashSales,
      details: 'FEED_CASH_SALE ledger entries without transaction reference'
    });
  }

  return {
    counts: { transactions: txCount, ledgerEntries: ledgerCount, settlements: settlementCount, activeFarmers: farmerCount },
    exceptions
  };
};

const buildAudit = (data) => {
  const { counts, exceptions } = data;
  return {
    counts,
    exceptions,
    hasExceptions: exceptions.length > 0
  };
};

module.exports = { fetchAuditData, buildAudit };