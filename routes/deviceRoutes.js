const express = require('express');
const router = express.Router();
const { register, approve, revoke } = require('../controllers/deviceController');
const { authMiddleware, roleCheck } = require('../middlewares/authMiddleware'); // <-- import

// ✅ Registration: any authenticated user (porter/admin) can register their own device
router.post('/register', authMiddleware, register);

// ✅ Approval & Revocation: only administrators can perform these actions
router.put('/approve/:id', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), approve);
router.put('/revoke/:id', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), revoke);

module.exports = router;