// routes/zoneRoutes.js
const express = require('express');
const router = express.Router();
const zoneController = require('../controllers/zoneController');
// const auth = require('../middlewares/authMiddleware');
const { authMiddleware, roleCheck } = require('../middlewares/authMiddleware');
router.use(authMiddleware);

const ZONE_MANAGEMENT_ROLES = ['SUPER_ADMIN', 'ADMIN', 'MANAGER'];
const ZONE_READ_ROLES = [...ZONE_MANAGEMENT_ROLES, 'PORTER'];

router.post('/', roleCheck(...ZONE_MANAGEMENT_ROLES), zoneController.createZone);
router.get('/', roleCheck(...ZONE_MANAGEMENT_ROLES), zoneController.getAllZones);
router.get('/active', roleCheck(...ZONE_READ_ROLES), zoneController.getActiveZones);
router.get('/:id', roleCheck(...ZONE_MANAGEMENT_ROLES), zoneController.getZoneById);
router.put('/:id', roleCheck(...ZONE_MANAGEMENT_ROLES), zoneController.updateZone);
router.delete('/:id', roleCheck(...ZONE_MANAGEMENT_ROLES), zoneController.deleteZone);

module.exports = router;