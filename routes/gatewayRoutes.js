const express = require('express');
const router = express.Router();
const gatewayController = require('../controllers/gatewayController');
const { authMiddleware, roleCheck } = require('../middlewares/authMiddleware');
const { gatewayAuth, provisionAuth } = require('../middlewares/gatewayAuth');

const ADMIN_ONLY = ['SUPER_ADMIN', 'ADMIN'];

router.post('/:gatewayId/rotate-token', authMiddleware, roleCheck(...ADMIN_ONLY), gatewayController.rotateToken);
router.post('/:gatewayId/confirm-rotation', authMiddleware, roleCheck(...ADMIN_ONLY), gatewayController.confirmRotation);
router.get('/provision', authMiddleware, gatewayController.getProvisionData);

router.post('/provision/confirm', provisionAuth, gatewayController.confirmProvision);

router.post('/admin/retry/:jobId', authMiddleware, roleCheck(...ADMIN_ONLY), gatewayController.retryFailedJob);

router.post('/heartbeat', gatewayAuth, gatewayController.heartbeat);
router.get('/jobs', gatewayAuth, gatewayController.claimJobs);
router.post('/job/:jobId/sent', gatewayAuth, gatewayController.markSent);
router.post('/job/:jobId/failed', gatewayAuth, gatewayController.markFailed);
router.get('/status', gatewayAuth, gatewayController.getStatus);

module.exports = router;