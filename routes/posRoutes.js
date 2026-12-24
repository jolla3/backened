const express = require('express');
const router = express.Router();
const posController = require('../controllers/posController');
const deviceMiddleware = require('../middlewares/deviceMiddleware');
const { authMiddleware } = require('../middlewares/authMiddleware');
const rateLimit = require('../middlewares/rateLimit');

// Farmer Lookup (browser/Android POS read path). Tenant isolation comes from the
// authenticated cooperative; read-only analytics remain available to porters.
router.get('/search', authMiddleware, posController.searchFarmers);

// Offline bootstrap/current-rate reads are authenticated but independent of
// device SIM/gateway provisioning. Writes still require device auth below.
router.get('/offline-data', authMiddleware, posController.getOfflineData);
router.get('/current-rate', authMiddleware, posController.getCurrentMilkRate);

// Milk Transaction Recording (Requires Device Auth)
router.post('/milk', deviceMiddleware, posController.recordMilkTransaction);
router.post('/milk/manual/batch', deviceMiddleware, posController.addPorterMissedMilkEntryBatch);
router.get('/porter/my-shift-summary', deviceMiddleware, posController.getMyShiftSummary);

// Transaction Verification (Public - for QR scanning, intentionally limited payload)
router.get(
  '/verify/:receiptNum',
  rateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'receipt-verify' }),
  posController.verifyTransaction
);

// Porter Performance
router.get('/porter/:porter_id/performance', authMiddleware, posController.getPorterPerformance);

// Daily Summary
router.get('/summary', authMiddleware, posController.getDailySummary);

// Sync Offline Transactions (Requires Device Auth)
router.post('/sync', deviceMiddleware, posController.syncOfflineTransactions);

// Farmer History (device-authenticated). ID route is preferred; code route is legacy.
router.get('/farmer/id/:farmerId/history', deviceMiddleware, posController.getFarmerHistoryById);
router.get('/farmer/:farmer_code/history', deviceMiddleware, posController.getFarmerHistory);

router.get('/porters/:porter_id/farmers', authMiddleware, posController.getFarmersCollectedByPorter);
router.get('/chart-data', authMiddleware, posController.getPerformanceChartData);
router.get('/top-farmers', authMiddleware, posController.getTopFarmers);
router.get('/zone-performance', authMiddleware, posController.getZonePerformance);
router.get('/porter-ranking', authMiddleware, posController.getPorterRanking);

module.exports = router;
