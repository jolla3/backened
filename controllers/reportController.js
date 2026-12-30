const reportService = require('../services/reportService');
const comparisonService = require('../services/reports/comparisonService');
const monthlyPaymentService = require('../services/monthlyPaymentService');
const accountingReportService = require('../services/reports/accountingReportService');
const {
  createMonthlySummaryWorkbook,
  createBankPaymentsZipByBank,
  buildSummaryFilename,
  buildBankZipFilename,
} = require('../utils/excel');
const logger = require('../utils/logger');

// json2csv v6 exports { parse, Parser } — not { json2csv }
const { parse: parseToCsv } = require('json2csv');

/**
 * Flatten the monthly report object into an array of simple rows for CSV.
 * Nested charts/graphs are omitted; executive + operational totals are exported.
 */
function flattenReportForCsv(report, year, month) {
  if (!report || typeof report !== 'object') {
    return [{ year, month, note: 'No report data' }];
  }

  const kpis = report.executiveKpis || report.overview || {};
  const operational = report.operational || {};
  const financial = report.financial || {};

  if (Array.isArray(report.rows) && report.rows.length) {
    return report.rows;
  }
  if (Array.isArray(report) && report.length) {
    return report;
  }

  const summary = {
    year,
    month,
    cooperative:
      (report.cooperative && report.cooperative.name) ||
      report.cooperative ||
      '',
    totalLitres:
      kpis.totalLitres ?? operational.totalLitres ?? '',
    totalMilkPayout:
      kpis.totalMilkPayout ??
      operational.totalPayout ??
      financial.totalMilkPayout ??
      '',
    totalFeedRevenue:
      kpis.totalFeedRevenue ?? financial.totalFeedRevenue ?? '',
    activeFarmers:
      kpis.activeFarmers ?? operational.uniqueFarmersCount ?? '',
    transactionCount:
      kpis.transactionCount ?? operational.transactionCount ?? '',
  };

  return [summary];
}

const getMonthly = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const month = parseInt(req.query.month) || new Date().getMonth() + 1;
    const report = await reportService.getMonthlyReport(year, month, cooperativeId);
    res.json(report);
  } catch (error) {
    logger.error('Get monthly report failed', { error: error.message, coopId: req.user.cooperativeId });
    res.status(400).json({ error: error.message });
  }
};

const getMonthOverMonth = async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const month = parseInt(req.query.month) || new Date().getMonth() + 1;
    const comparison = await comparisonService.getPeriodComparison(
      year,
      month,
      req.user.cooperativeId
    );
    res.json(comparison);
  } catch (error) {
    logger.error('Get month-over-month comparison failed', {
      error: error.message,
      coopId: req.user.cooperativeId,
    });
    res.status(400).json({ error: error.message });
  }
};

const exportCSV = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;

    const year = parseInt(req.query.year) || new Date().getFullYear();
    const month = parseInt(req.query.month) || new Date().getMonth() + 1;

    const data = await reportService.getMonthlyReport(year, month, cooperativeId);

    // Flatten nested monthly report into a single CSV-friendly row of KPIs
    // (full nested JSON is not a valid flat CSV structure)
    const flat = flattenReportForCsv(data, year, month);
    const csv = parseToCsv(flat);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=report_${year}_${String(month).padStart(2, '0')}.csv`
    );
    res.send(csv);
  } catch (error) {
    logger.error('Export CSV failed', { error: error.message, coopId: req.user.cooperativeId });
    res.status(400).json({ error: error.message });
  }
};

/**
 * JSON preview of authoritative monthly payment rows (Ledger-based).
 * GET /api/reports/monthly-payment?year=2026&month=9
 */
const getMonthlyPayment = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const month = parseInt(req.query.month, 10) || new Date().getMonth() + 1;

    const result = await monthlyPaymentService.calculateMonthlyPayments({
      cooperativeId,
      year,
      month,
    });

    const missingBankDetails = monthlyPaymentService.findMissingBankDetails(result);

    res.json({
      success: true,
      basis: 'month_only_wallet_activity_analysis',
      isBankInstruction: false,
      warning: 'Month-only analysis based on wallet ledger posting timestamps. It is not a locked settlement payout or bank instruction.',
      cooperative: result.cooperative,
      period: {
        year: result.period.year,
        month: result.period.month,
        periodStart: result.period.periodStart,
        periodEnd: result.period.periodEnd,
        nextPeriodStart: result.period.nextPeriodStart,
      },
      totals: result.totals,
      farmerCount: result.rows.length,
      missingBankDetailsCount: missingBankDetails.length,
      missingBankDetails,
      rows: result.rows.map((r) => ({
        farmerId: r.farmerId,
        farmerCode: r.farmerCode,
        farmerName: r.farmerName,
        milkLitres: r.milkLitres,
        grossEarnings: r.grossEarnings,
        deductions: r.deductions,
        bonuses: r.bonuses,
        adjustments: r.adjustments,
        periodNet: r.periodNet,
        // Month-isolated payout (does not include prior-month opening)
        netPayout: r.netPayout,
        openingBalance: r.openingBalance,
        closingBalance: r.closingBalance,
        amountOwedToCooperative: r.amountOwedToCooperative,
        hasBankAccount: Boolean(String(r.accountNumber || '').trim()),
      })),
    });
  } catch (error) {
    logger.error('Get monthly payment failed', {
      error: error.message,
      coopId: req.user.cooperativeId,
    });
    res.status(400).json({ success: false, error: error.message });
  }
};

/**
 * Monthly Summary Excel (no bank columns).
 * GET /api/reports/monthly-payment/excel/summary?year=2026&month=9
 */
const exportMonthlySummaryExcel = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const month = parseInt(req.query.month, 10) || new Date().getMonth() + 1;

    const { report, rows, excludedLegacyCount } = await accountingReportService.getBankPaymentInstructions({
      cooperativeId,
      year,
      month,
    });
    const cooperative = await require('../models/cooperative').findById(cooperativeId).select('name').lean();
    const workbook = await createMonthlySummaryWorkbook({
      basis: 'locked_settlement_v2',
      excludedLegacyCount,
      rows: report.details.map((d) => ({
        farmerCode: d.farmerCode,
        farmerName: d.farmerName,
        milkLitres: Number(d.grossMilkLitres) || 0,
        milkEarnings: d.milkEarnings,
        openingDebtCarry: d.priorDebtCarry,
        feedRecovery: d.feedRecovery,
        otherDeductions: d.otherDeductions,
        settlementEntitlement: d.settlementEntitlement,
        settlementAmount: d.settlementAmount ?? 0,
        confirmedPaid: d.amountPaid ?? 0,
        pendingReserved: d.pendingReserved ?? 0,
        writtenOffNet: d.writtenOffNet ?? 0,
        outstandingLiability: d.outstandingLiability ?? 0,
        debtCarry: d.debtCarry,
        status: d.status,
      })),
      totals: {
        milkLitres: report.details.reduce((s, d) => s + (Number(d.grossMilkLitres) || 0), 0),
        milkEarnings: report.summary.totalMilkEarnings,
        openingDebtCarry: report.summary.totalOpeningDebtCarry,
        feedRecovery: report.summary.totalFeedRecovery,
        otherDeductions: report.summary.totalOtherDeductions,
        settlementEntitlement: report.summary.totalEntitlement,
        settlementAmount: report.summary.totalSettlementAmount,
        confirmedPaid: report.summary.totalConfirmedPaid,
        pendingReserved: report.summary.totalPendingReserved,
        writtenOffNet: report.summary.totalWrittenOffNet,
        outstandingLiability: report.summary.totalOutstandingLiability,
        debtCarry: report.summary.totalDebtCarry,
      },
    });
    const filename = buildSummaryFilename({
      year,
      month,
      cooperativeName: cooperative?.name || 'Cooperative',
    });

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    logger.error('Export monthly summary excel failed', {
      error: error.message,
      coopId: req.user.cooperativeId,
    });
    if (!res.headersSent) {
      res.status(400).json({ success: false, error: error.message });
    }
  }
};

/**
 * Bank Payment Excel — Amount is the same netPayout from monthlyPaymentService.
 * Blocks generation if any payable farmer is missing accountNumber.
 * GET /api/reports/monthly-payment/excel/bank?year=2026&month=9
 */
const exportBankPaymentExcel = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const month = parseInt(req.query.month, 10) || new Date().getMonth() + 1;

    const { rows: instructionRows, excludedLegacyCount } = await accountingReportService.getBankPaymentInstructions({
      cooperativeId,
      year,
      month,
    });
    const cooperative = await require('../models/cooperative').findById(cooperativeId).select('name').lean();
    const farmerIds = instructionRows.map((r) => r.farmerId);
    const farmers = farmerIds.length
      ? await require('../models/farmer').find({ _id: { $in: farmerIds }, cooperativeId })
          .select('_id bankName accountNumber')
          .lean()
      : [];
    const bankById = new Map(farmers.map((f) => [String(f._id), f]));

    const payableRows = instructionRows
      .map((r) => {
        const farmer = bankById.get(String(r.farmerId)) || {};
        return {
          farmerName: r.farmerName,
          accountNumber: String(farmer.accountNumber || '').trim(),
          netPayout: r.netPayout,
          bankName: String(farmer.bankName || '').trim(),
          settlementAmount: r.settlementAmount,
          confirmedPaid: r.confirmedPaid,
          pendingReserved: r.pendingReserved,
          writtenOffNet: r.writtenOffNet,
          outstandingLiability: r.outstandingLiability,
        };
      })
      .filter((r) => r.netPayout > 0);

    // Payable farmers must have account numbers (bank file cannot omit them)
    const missingBankDetails = payableRows
      .filter((r) => !r.accountNumber)
      .map((r) => ({
        farmerName: r.farmerName,
        netPayout: r.netPayout,
        settlementAmount: r.settlementAmount,
      }));
    if (missingBankDetails.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Some farmers with locked settlement liability are missing bank account details',
        missingBankDetails,
        excludedLegacyCount,
      });
    }

    // One Excel per bankName, packaged as a ZIP folder
    const { buffer, bankCount, banks } = await createBankPaymentsZipByBank(payableRows, {
      cooperativeName: cooperative?.name || 'Cooperative',
      year,
      month,
    });

    const filename = buildBankZipFilename({
      year,
      month,
      cooperativeName: cooperative?.name || 'Cooperative',
    });

    logger.info('Bank payment ZIP generated', {
      coopId: cooperativeId,
      year,
      month,
      bankCount,
      banks,
      payableFarmers: payableRows.length,
    });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (error) {
    logger.error('Export bank payment excel failed', {
      error: error.message,
      coopId: req.user.cooperativeId,
    });
    if (!res.headersSent) {
      res.status(400).json({ success: false, error: error.message });
    }
  }
};


const parsePeriod = (req) => {
  const year = req.query.year ? parseInt(req.query.year, 10) : null;
  const month = req.query.month ? parseInt(req.query.month, 10) : null;
  return { year, month };
};

const getAccountingOverview = async (req, res) => {
  try {
    const cooperativeId = req.user.cooperativeId;
    const { year, month } = parsePeriod(req);
    const feedPeriodYear = req.query.feedPeriodYear
      ? parseInt(req.query.feedPeriodYear, 10)
      : year;
    const feedPeriodMonth = req.query.feedPeriodMonth
      ? parseInt(req.query.feedPeriodMonth, 10)
      : month;
    const [settlements, payments, liabilities, feedRecovery, liveWallet] = await Promise.all([
      accountingReportService.fetchSettlementReport({ cooperativeId, year, month }),
      accountingReportService.fetchPaymentsReport({ cooperativeId, year, month, limit: 100 }),
      accountingReportService.fetchLiabilitiesReport({ cooperativeId, year, month }),
      accountingReportService.fetchFeedRecoveryReport({
        cooperativeId,
        year,
        month,
        feedPeriodYear,
        feedPeriodMonth,
      }),
      accountingReportService.fetchLiveWalletSummary({ cooperativeId }),
    ]);
    return res.json({
      success: true,
      period: year && month ? { year, month } : null,
      labels: {
        liveWallet: liveWallet.labels.liveWallet,
        calendarMilkMonth: settlements.labels.calendarMilkMonth,
        feedPeriod: feedRecovery.labels.feedPeriod,
        settlementAmount: settlements.labels.settlementAmount,
        walletTransfer: settlements.labels.walletTransfer,
        confirmedCashPaid: settlements.labels.confirmedCashPaid,
        pendingInstruction: settlements.labels.pendingInstruction,
        outstandingLiability: liabilities.labels.outstandingLiability,
        feedRecovery: feedRecovery.labels.recoveryAllocation,
      },
      liveWallet: liveWallet.summary,
      settlements,
      payments,
      liabilities,
      feedRecovery,
    });
  } catch (error) {
    logger.error('Get accounting overview failed', { error: error.message });
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const getAccountingSettlements = async (req, res) => {
  try {
    const { year, month } = parsePeriod(req);
    const result = await accountingReportService.fetchSettlementReport({
      cooperativeId: req.user.cooperativeId,
      year,
      month,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Get accounting settlement report failed', { error: error.message });
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const getAccountingPayments = async (req, res) => {
  try {
    const { year, month } = parsePeriod(req);
    const result = await accountingReportService.fetchPaymentsReport({
      cooperativeId: req.user.cooperativeId,
      year,
      month,
      status: req.query.status,
      settlementId: req.query.settlementId,
      farmerId: req.query.farmerId,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Get accounting payments report failed', { error: error.message });
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const getAccountingLiabilities = async (req, res) => {
  try {
    const { year, month } = parsePeriod(req);
    const result = await accountingReportService.fetchLiabilitiesReport({
      cooperativeId: req.user.cooperativeId,
      year,
      month,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Get accounting liabilities report failed', { error: error.message });
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const getAccountingFeedRecovery = async (req, res) => {
  try {
    const { year, month } = parsePeriod(req);
    const result = await accountingReportService.fetchFeedRecoveryReport({
      cooperativeId: req.user.cooperativeId,
      year,
      month,
      allocationYear: req.query.allocationYear ? parseInt(req.query.allocationYear, 10) : null,
      allocationMonth: req.query.allocationMonth ? parseInt(req.query.allocationMonth, 10) : null,
      feedPeriodYear: req.query.feedPeriodYear ? parseInt(req.query.feedPeriodYear, 10) : null,
      feedPeriodMonth: req.query.feedPeriodMonth ? parseInt(req.query.feedPeriodMonth, 10) : null,
      farmerId: req.query.farmerId,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Get accounting feed recovery report failed', { error: error.message });
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
};

const getAccountingLiveWallet = async (req, res) => {
  try {
    const result = await accountingReportService.fetchLiveWalletSummary({
      cooperativeId: req.user.cooperativeId,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logger.error('Get live wallet report failed', { error: error.message });
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
};

module.exports = {
  getMonthly,
  getMonthOverMonth,
  exportCSV,
  getMonthlyPayment,
  exportMonthlySummaryExcel,
  exportBankPaymentExcel,
  getAccountingOverview,
  getAccountingSettlements,
  getAccountingPayments,
  getAccountingLiabilities,
  getAccountingFeedRecovery,
  getAccountingLiveWallet,
};