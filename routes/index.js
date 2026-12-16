const express = require('express');
const router = express.Router();

const authRoutes = require('./authRoutes');
const farmerRoutes = require('./farmerRoutes');
const porterRoutes = require('./porterRoutes');
const milkRoutes = require('./milkRoutes');
const inventoryRoutes = require('./inventoryRoutes');
const pricingRoutes = require('./pricingRoutes');
const feedPurchaseRoutes = require('./feedPurchaseRoutes');
const syncRoutes = require('./syncRoutes');
const qrRoutes = require('./qrRoutes');
const reportRoutes = require('./reportRoutes');
const notificationRoutes = require('./notificationRoutes');
const deviceRoutes = require('./deviceRoutes');
const dashboardRoutes = require('./dashboardRoutes');
const posRoutes = require('./posRoutes')
const cooperativeRoutes = require('./cooperativeRoutes')
const monitoring = require('./monitoring');
const zoneRoutes = require('./zoneRoutes');
const userRoutes = require('./userRoutes');
const settlementRoutes = require('./settlementRoutes');
const { authMiddleware, roleCheck } = require('../middlewares/authMiddleware');
const developerRoutes = require('./developerRoutes');
const gatewayRoutes = require('./gatewayRoutes');
const deductionRoutes = require('./deductionRoutes');
const importRoutes = require('./importRoutes');

router.use('/dev', developerRoutes);
// Public routes
router.use('/auth', authRoutes);
router.use('/coop',  cooperativeRoutes)
router.use('/users', userRoutes);

// Protected routes

const BACK_OFFICE = ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'ACCOUNTANT'];

router.use('/farmers', authMiddleware, roleCheck(...BACK_OFFICE), farmerRoutes);
router.use('/imports', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), importRoutes);
router.use('/porters', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN'), porterRoutes);
router.use('/milk', authMiddleware, roleCheck(...BACK_OFFICE), milkRoutes);
router.use('/inventory', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN','MANAGER'), inventoryRoutes);
router.use('/deductions', authMiddleware, roleCheck(...BACK_OFFICE), deductionRoutes);
router.use('/pricing', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN'), pricingRoutes);
router.use('/feed', authMiddleware, roleCheck(...BACK_OFFICE), feedPurchaseRoutes);
router.use('/sync', syncRoutes);
router.use('/qr', qrRoutes);
router.use('/zones', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN','MANAGER'), zoneRoutes);

router.use('/gateway', gatewayRoutes);
// app.use('/api/monitoring', monitoringRoutes);
router.use('/monitoring', authMiddleware, roleCheck(...BACK_OFFICE), monitoring);
router.use('/settlements', settlementRoutes);
router.use('/pos', posRoutes);
router.use('/reports', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN'), reportRoutes);
router.use('/notifications', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN','MANAGER'), notificationRoutes);
router.use('/devices', authMiddleware, deviceRoutes);
router.use('/dashboard', authMiddleware, roleCheck('SUPER_ADMIN','ADMIN'), dashboardRoutes);

module.exports = router;