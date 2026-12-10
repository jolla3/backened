const express = require('express');
const router = express.Router();
const {
  triggerSMS,
  broadcastSMS,
  sendMonthlySummary,
  sendFeedNotification,
} = require('../controllers/notificationController');
const { authMiddleware } = require('../middlewares/authMiddleware');
const rateLimit = require('../middlewares/rateLimit');

const notificationLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  keyPrefix: 'notifications',
  message: 'Too many notification requests, please try again later'
});

// All routes require authentication and an authorised back-office role
// (role enforcement is applied when the router is mounted).
router.post('/send', authMiddleware, notificationLimiter, triggerSMS);
router.post('/broadcast', authMiddleware, notificationLimiter, broadcastSMS);
router.post('/monthly-summary', authMiddleware, notificationLimiter, sendMonthlySummary);
router.post('/feed-notification', authMiddleware, notificationLimiter, sendFeedNotification);

module.exports = router;
