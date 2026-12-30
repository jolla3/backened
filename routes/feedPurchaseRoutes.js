const express = require('express');
const router = express.Router();
const { getFeedPurchaseFarmers, purchaseFeed } = require('../controllers/feedPurchaseController');
const {
  listAllocations,
  getAllocationBreakdown,
  createFeedReturn,
  listFeedReturns,
  listReturnableFeedSales,
} = require('../controllers/feedAccountingController');

// ✅ PROTECTED ROUTES (mounted under auth + back-office roles)
router.get('/farmers/search', getFeedPurchaseFarmers);
router.post('/purchase', purchaseFeed);

// Feed returns/refunds (immutable, line-level partial)
router.get('/sales', listReturnableFeedSales);
router.post('/returns', createFeedReturn);
router.get('/returns', listFeedReturns);

// Feed recovery allocation subledger (non-wallet)
router.get('/allocations', listAllocations);
router.get('/allocations/breakdown', getAllocationBreakdown);

module.exports = router;
