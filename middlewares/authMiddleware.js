// middlewares/authMiddleware.js
const jwt = require('jsonwebtoken');
const config = require('../config');
const logger = require('../utils/logger');
const User = require('../models/user');
const Porter = require('../models/porter');
const Cooperative = require('../models/cooperative');

const normalizeRole = (role) => String(role || '').trim().toUpperCase();

/**
 * Resolve the account referenced by a token and make sure the account, its
 * cooperative and its token version are still valid. Returns null when the
 * account cannot be used.
 */
const resolveAccount = async (decoded) => {
  const role = normalizeRole(decoded.role);

  if (role === 'PORTER') {
    const porter = await Porter.findOne({ _id: decoded.id, isActive: true })
      .select('role cooperativeId tokenVersion')
      .lean();
    return porter ? { account: porter, role: porter.role || 'porter' } : null;
  }

  // Developer tokens are handled by developerAuth and must never satisfy the
  // cooperative-user middleware.
  if (role === 'DEVELOPER' || role === 'PLATFORM_DEVELOPER') {
    return null;
  }

  const user = await User.findOne({ _id: decoded.id, isActive: true })
    .select('role cooperativeId tokenVersion')
    .lean();
  return user ? { account: user, role: user.role } : null;
};

const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }

  const token = authHeader.split(' ')[1];

  let decoded;
  try {
    decoded = jwt.verify(token, config.JWT_SECRET);
  } catch (error) {
    logger.error('Auth failed', {
      error: error.message,
      correlationId: req.correlationId
    });
    return res.status(401).json({ error: 'Invalid token' });
  }

  try {
    const resolved = await resolveAccount(decoded);
    if (!resolved) {
      return res.status(401).json({ error: 'Account is not active' });
    }

    const { account, role } = resolved;

    // Token invalidation: a password reset / deactivation / cooperative move
    // bumps tokenVersion, which invalidates every previously issued token.
    const tokenVersion = decoded.tv == null ? 0 : Number(decoded.tv);
    if (tokenVersion !== (account.tokenVersion || 0)) {
      return res.status(401).json({ error: 'Session expired, please sign in again' });
    }

    if (!account.cooperativeId) {
      return res.status(403).json({ error: 'Account is not associated with a cooperative' });
    }

    const cooperative = await Cooperative.findById(account.cooperativeId)
      .select('isActive')
      .lean();
    if (!cooperative || cooperative.isActive === false) {
      return res.status(403).json({ error: 'Cooperative is inactive' });
    }

    req.user = {
      id: account._id,
      role,
      cooperativeId: account.cooperativeId
    };
    if (decoded.email) req.user.email = decoded.email;

    return next();
  } catch (error) {
    logger.error('Auth verification failed', {
      error: error.message,
      correlationId: req.correlationId
    });
    return res.status(401).json({ error: 'Invalid token' });
  }
};

const roleCheck = (...roles) => {
  const required = roles.map(normalizeRole);
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (!required.includes(normalizeRole(req.user.role))) {
      logger.warn('Forbidden access', {
        userId: req.user.id,
        requestedRole: req.user.role,
        requiredRoles: required,
        correlationId: req.correlationId
      });
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
    }

    next();
  };
};

module.exports = { authMiddleware, roleCheck, normalizeRole };
