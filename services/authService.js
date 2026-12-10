const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const config = require('../config');
const User = require('../models/user');
const Porter = require('../models/porter');
const Cooperative = require('../models/cooperative');
const logger = require('../utils/logger');

const normalizeRole = (role) => String(role || '').trim().toUpperCase();

const hashPassword = async (password) => {
  const salt = await bcrypt.genSalt(12);
  return await bcrypt.hash(password, salt);
};

const comparePassword = async (password, hashedPassword) => {
  return await bcrypt.compare(password, hashedPassword);
};

const generateJWT = (userId, role, email, cooperativeId, adminId = null, tokenVersion = 0) => {
  const payload = {
    id: userId,
    role,
    email,
    cooperativeId,
    adminId: role === 'admin' ? adminId : null,
    tv: Number(tokenVersion) || 0
  };

  return jwt.sign(payload, config.JWT_SECRET, { expiresIn: '8h' });
};

const verifyJWT = (token) => {
  try {
    return jwt.verify(token, config.JWT_SECRET);
  } catch (error) {
    throw new Error('Invalid token');
  }
};

const assertCooperativeUsable = async (cooperativeId) => {
  if (!cooperativeId) {
    throw new Error('Account is not associated with a cooperative');
  }
  const cooperative = await Cooperative.findById(cooperativeId).select('isActive');
  if (!cooperative) {
    throw new Error('Cooperative not found');
  }
  if (cooperative.isActive === false) {
    throw new Error('Cooperative is deactivated');
  }
  return cooperative;
};

// Email/Password Login
const login = async (email, password) => {
  const user = await User.findOne({ email }).select('+password');

  if (!user) {
    throw new Error('Invalid credentials');
  }

  if (!user.isActive) {
    throw new Error('Account is deactivated');
  }

  const isValidPassword = await comparePassword(password, user.password);

  if (!isValidPassword) {
    throw new Error('Invalid credentials');
  }

  // Never infer a tenant. A user without an explicit cooperative association
  // must be fixed by an administrator rather than silently attached to the
  // first cooperative in the database.
  await assertCooperativeUsable(user.cooperativeId);

  user.lastLogin = new Date();
  await user.save();

  const token = generateJWT(
    user._id,
    user.role,
    user.email,
    user.cooperativeId,
    user._id,
    user.tokenVersion
  );

  return {
    token,
    user: {
      id: user._id,
      email: user.email,
      role: user.role,
      name: user.name,
      cooperativeId: user.cooperativeId,
      adminId: user._id
    }
  };
};

// Porter PIN Login
const PORTER_MAX_FAILED_ATTEMPTS = 5;
const PORTER_LOCK_MS = 15 * 60_000;

const porterLogin = async (phone, pin) => {
  // PIN is selected explicitly because the schema marks it select:false.
  const porter = await Porter.findOne({ phone }).select('+pin');

  if (!porter || !porter.pin) {
    throw new Error('Invalid credentials');
  }

  if (porter.lockUntil && porter.lockUntil.getTime() > Date.now()) {
    throw new Error('Account temporarily locked. Please try again later.');
  }

  // Support hashed PINs (bcrypt) while remaining compatible with legacy
  // plaintext PIN values until they are migrated.
  const pinMatches = porter.pin.startsWith('$2')
    ? await bcrypt.compare(String(pin), porter.pin)
    : porter.pin === String(pin);

  if (!pinMatches) {
    porter.failedLoginAttempts = (porter.failedLoginAttempts || 0) + 1;
    if (porter.failedLoginAttempts >= PORTER_MAX_FAILED_ATTEMPTS) {
      porter.lockUntil = new Date(Date.now() + PORTER_LOCK_MS);
      porter.failedLoginAttempts = 0;
    }
    await porter.save();
    throw new Error('Invalid credentials');
  }

  if (!porter.isActive) {
    throw new Error('Porter account is deactivated');
  }

  if (!porter.cooperativeId) {
    throw new Error('Porter not assigned to any cooperative');
  }

  await assertCooperativeUsable(porter.cooperativeId);

  porter.lastLogin = new Date();
  porter.failedLoginAttempts = 0;
  porter.lockUntil = null;
  await porter.save();

  const token = generateJWT(
    porter._id,
    porter.role,
    porter.phone,
    porter.cooperativeId,
    null,
    porter.tokenVersion
  );

  return {
    token,
    user: {
      id: porter._id,
      phone: porter.phone,
      role: 'porter',
      name: porter.name,
      cooperativeId: porter.cooperativeId
    }
  };
};

// Register User with Cooperative Scoping
//
// Public registration is intentionally limited to bootstrapping the FIRST
// administrator of a cooperative during onboarding. It must never accept a
// caller-selected privileged role, and it must not allow joining an existing
// cooperative. Additional users are created by an authenticated administrator
// through the user-management endpoints.
const register = async (email, password, name, role, cooperativeId) => {
  await assertCooperativeUsable(cooperativeId);

  const requestedRole = normalizeRole(role || 'ADMIN');
  if (requestedRole !== 'ADMIN') {
    throw new Error('Public registration may only create the initial cooperative administrator');
  }

  const existingUser = await User.findOne({ email });

  if (existingUser) {
    throw new Error('Email already registered');
  }

  const existingUsers = await User.countDocuments({ cooperativeId, isActive: true });
  if (existingUsers > 0) {
    throw new Error('This cooperative already has users. Ask an administrator to create your account.');
  }

  const hashedPassword = await hashPassword(password);

  const user = await User.create({
    email: email.toLowerCase().trim(),
    password: hashedPassword,
    name,
    role: 'ADMIN',
    cooperativeId
  });

  logger.info('Initial cooperative administrator registered', {
    userId: user._id,
    cooperativeId
  });

  const token = generateJWT(
    user._id,
    user.role,
    user.email,
    user.cooperativeId,
    user._id,
    user.tokenVersion
  );

  return {
    token,
    user: {
      id: user._id,
      email: user.email,
      role: user.role,
      name: user.name,
      cooperativeId: user.cooperativeId,
      adminId: user._id
    }
  };
};

// Get Cooperative by Admin ID
const getCooperativeByAdmin = async (adminId) => {
  const cooperative = await Cooperative.findOne({ adminId }).lean();

  if (!cooperative) {
    throw new Error('Cooperative not found for this admin');
  }

  return cooperative;
};

module.exports = {
  hashPassword,
  comparePassword,
  generateJWT,
  verifyJWT,
  login,
  porterLogin,
  register,
  getCooperativeByAdmin,
  normalizeRole
};
