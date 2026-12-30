const express = require('express');
const router = express.Router();
const {
  getMonthly,
  exportCSV,
  getMonthlyPayment,
  exportMonthlySummaryExcel,
  exportBankPaymentExcel,
  getMonthOverMonth,
  getAccountingOverview,
  getAccountingSettlements,
  getAccountingPayments,
  getAccountingLiabilities,
  getAccountingFeedRecovery,
  getAccountingLiveWallet,
} = require('../controllers/reportController');

// Existing reports
router.get('/monthly', getMonthly);
router.get('/month-over-month', getMonthOverMonth);
router.get('/export', exportCSV);

// Accounting reconciliation reports (separate wallet, liability, settlement, payment, recovery bases)
router.get('/accounting/overview', getAccountingOverview);
router.get('/accounting/settlements', getAccountingSettlements);
router.get('/accounting/payments', getAccountingPayments);
router.get('/accounting/liabilities', getAccountingLiabilities);
router.get('/accounting/feed-recovery', getAccountingFeedRecovery);
router.get('/accounting/live-wallet', getAccountingLiveWallet);

// Month-only wallet activity analysis (explicitly not a bank instruction) + locked settlement exports
router.get('/monthly-payment', getMonthlyPayment);
router.get('/monthly-payment/excel/summary', exportMonthlySummaryExcel);
router.get('/monthly-payment/excel/bank', exportBankPaymentExcel);

module.exports = router;
