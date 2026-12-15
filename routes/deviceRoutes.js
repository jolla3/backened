const express = require('express');
const router = express.Router();
const {
  register,
  list,
  detail,
  update,
  heartbeat,
  approve,
  revoke,
} = require('../controllers/deviceController');
const { authMiddleware, roleCheck } = require('../middlewares/authMiddleware');

// ✅ Registration: any authenticated user (porter/admin) can register their own device
router.post('/register', authMiddleware, register);

// Administrator device management. All reads/writes are cooperative-scoped in
// the service layer.
router.get('/', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), list);
router.get('/:id', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), detail);
router.put('/:id', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), update);
router.post('/:id/heartbeat', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), heartbeat);

// ✅ Approval & Revocation: only administrators can perform these actions
router.put('/approve/:id', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), approve);
router.put('/revoke/:id', authMiddleware, roleCheck('SUPER_ADMIN', 'ADMIN'), revoke);

module.exports = router;
