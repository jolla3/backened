// services/reports/executiveKpiBuilder.js

const buildExecutiveKpis = (operational, financial, settlement) => {
  const { overview } = operational;
  const { currentLiability, farmerDebt, farmersInDebt, movementBreakdown } = financial;
  const { summary: settlementSummary } = settlement;

  // ── Operational (all from overview) ──
  const totalLitres = overview.totalMilkLitres || 0;
  const milkValueGenerated = overview.totalMilkValue || 0;      // operational value
  const averageRate = overview.weightedAverageRate || 0;        // from operational
  const activeFarmers = overview.activeFarmersWithDeliveries || 0;
  const totalFarmers = overview.totalFarmers || 0;
  const collectionEfficiency = totalFarmers > 0 ? (activeFarmers / totalFarmers) * 100 : 0;
  const transactions = overview.totalMilkTransactions || 0;

  // ── Feed revenue from completed Transaction feed sales (not legacy ledger) ──
  const productFeedRows = Array.isArray(financial.feedRevenueByProduct)
    ? financial.feedRevenueByProduct
    : [];
  const productFeedRevenue = productFeedRows.reduce(
    (sum, p) => sum + (Number(p.totalRevenue) || 0),
    0
  );
  const operationalFeedRevenue = operational.feedRevenue || {};
  const totalFeedRevenue = Number(
    operationalFeedRevenue.total != null ? operationalFeedRevenue.total : productFeedRevenue
  ) || 0;
  const cashFeedSales = Number(
    operationalFeedRevenue.cash != null
      ? operationalFeedRevenue.cash
      : productFeedRows.reduce((sum, p) => sum + (Number(p.cashRevenue) || 0), 0)
  ) || 0;
  const balanceFeedSales = Number(
    operationalFeedRevenue.balance != null
      ? operationalFeedRevenue.balance
      : productFeedRows.reduce((sum, p) => sum + (Number(p.balanceRevenue) || 0), 0)
  ) || 0;

  // ── Liability: cooperative payable liability L from v2 locked settlements ──
  const outstandingPayableLiability = Number(
    settlementSummary.totalOutstandingLiability ??
      financial.cooperativePayableLiability ??
      0
  ) || 0;
  const liveWalletPositive = Number(financial.liveWalletPositiveTotal ?? currentLiability ?? 0) || 0;
  const farmerDebtValue = Number(financial.liveWalletDeficitTotal ?? farmerDebt ?? 0) || 0;
  const farmersInDebtCount = farmersInDebt || 0;

  // ── Settlements: confirmed cash is separate from locked S / outstanding L ──
  const settlementsPaid = Number(settlementSummary.totalConfirmedPaid) || 0;
  const pendingSettlements = outstandingPayableLiability;
  const totalSettlementAmount = Number(settlementSummary.totalSettlementAmount) || 0;
  const pendingPaymentReservations = Number(settlementSummary.totalPendingReserved) || 0;
  const writtenOffNet = Number(settlementSummary.totalWrittenOffNet) || 0;
  const settlementCompletionRate = totalSettlementAmount > 0
    ? (settlementsPaid / totalSettlementAmount) * 100
    : 0;
  const legacyWalletLiabilityAlias = liveWalletPositive;

  // ── Movement Breakdown ──
  const milkCredits = movementBreakdown?.MILK_CREDIT?.amount || 0;
  const feedDebits = movementBreakdown?.FEED_DEBIT?.amount || 0;
  const settlementDebits = (movementBreakdown?.SETTLEMENT?.amount || 0)
    + (movementBreakdown?.SETTLEMENT_DEBIT?.amount || 0);
  const bonuses = movementBreakdown?.BONUS?.amount || 0;
  const penalties = movementBreakdown?.PENALTY?.amount || 0;
  const loans = movementBreakdown?.LOAN?.amount || 0;
  const interest = movementBreakdown?.INTEREST?.amount || 0;
  const manualAdjustments = movementBreakdown?.MANUAL_ADJUSTMENT?.amount || 0;
  const reversals = movementBreakdown?.REVERSAL?.amount || 0;

  // ── Liability reductions (renamed) ──
  const liabilityReductions = feedDebits + loans + penalties + interest;
  const movementLabels = {
    FEED_DEBIT: 'Legacy wallet feed debits posted to Ledger; new deferred-debt feed purchases do not create FEED_DEBIT rows',
    FEED_CASH_SALE: 'Legacy cash feed ledger rows; current feed revenue comes from completed feed Transactions',
  };

  return {
    milkOperations: {
      totalLitres,
      milkValueGenerated,
      averageRate,
      activeFarmers,
      collectionEfficiency: parseFloat(collectionEfficiency.toFixed(1)),
      transactions
    },
    cooperativeRevenue: {
      feedRevenue: totalFeedRevenue,
      cashFeedSales,
      balanceFeedSales,
      basis: 'Completed Transaction feed sales in calendar month; deferred balance feed debt is recovered in settlement and is not a wallet Ledger row; legacy FEED_CASH_SALE ledger rows excluded'
    },
    cooperativeLiability: {
      // Cooperative payable liability from locked settlements (not live wallet)
      currentLiability: outstandingPayableLiability,
      outstandingSettlementLiability: outstandingPayableLiability,
      confirmedCashPaid: settlementsPaid,
      pendingPaymentReservations,
      writtenOffNet,
      settlementAmountTotal: totalSettlementAmount,
      // Live wallet is a separate view and never a settlement payable
      liveWalletPositive: liveWalletPositive,
      liveWalletAlias: legacyWalletLiabilityAlias,
      farmerDebt: farmerDebtValue,
      liveWalletDeficit: farmerDebtValue,
      farmersInDebt: farmersInDebtCount
    },
    financialHealth: {
      settlementsPaid,
      totalSettlementAmount,
      pendingSettlements,
      pendingPaymentReservations,
      writtenOffNet,
      outstandingLiability: outstandingPayableLiability,
      settlementCompletionRate: parseFloat(settlementCompletionRate.toFixed(1)),
      labels: {
        settlementsPaid: 'Confirmed cash payments net of full reversals, never SETTLED settlement amount',
        pendingSettlements: 'Outstanding cooperative payable liability L, never open drafts',
        settlementCompletionRate: 'confirmed cash paid / locked settlement amount S'
      }
    },
    movementBreakdownLabels: movementLabels,
    movementBreakdown: {
      MILK_CREDIT: movementBreakdown?.MILK_CREDIT || { amount: 0, count: 0 },
      FEED_DEBIT: movementBreakdown?.FEED_DEBIT || { amount: 0, count: 0 },
      FEED_CASH_SALE: movementBreakdown?.FEED_CASH_SALE || { amount: 0, count: 0 },
      SETTLEMENT: movementBreakdown?.SETTLEMENT || { amount: 0, count: 0 },
      SETTLEMENT_DEBIT: movementBreakdown?.SETTLEMENT_DEBIT || { amount: 0, count: 0 },
      BONUS: movementBreakdown?.BONUS || { amount: 0, count: 0 },
      PENALTY: movementBreakdown?.PENALTY || { amount: 0, count: 0 },
      LOAN: movementBreakdown?.LOAN || { amount: 0, count: 0 },
      INTEREST: movementBreakdown?.INTEREST || { amount: 0, count: 0 },
      MANUAL_ADJUSTMENT: movementBreakdown?.MANUAL_ADJUSTMENT || { amount: 0, count: 0 },
      REVERSAL: movementBreakdown?.REVERSAL || { amount: 0, count: 0 }
    },
    liabilityReductions
  };
};

module.exports = { buildExecutiveKpis };