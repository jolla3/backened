const express = require('express');
const router = express.Router();
const { login, porterLogin, register, getCooperativeInfo } = require('../controllers/authController');
const { validate } = require('../middlewares/validationMiddleware');
const rateLimit = require('../middlewares/rateLimit');
const { authMiddleware } = require('../middlewares/authMiddleware');
const Joi = require('joi');

const loginSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(8).required()
});

const porterLoginSchema = Joi.object({
  phone: Joi.string().required(),
  pin: Joi.string().required()
});

const registerSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(8).required(),
  name: Joi.string().min(2).required(),
  // The value is validated and constrained in authService: public registration
  // may only bootstrap the first ADMIN of a cooperative.
  role: Joi.string().optional(),
  cooperativeId: Joi.string().required()
});

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 20,
  keyPrefix: 'auth',
  message: 'Too many authentication attempts, please try again later'
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 10,
  keyPrefix: 'register',
  message: 'Too many registration attempts, please try again later'
});

// Public login endpoint
router.post('/login', authLimiter, validate(loginSchema), login);

// Porter PIN login endpoint
router.post('/porter-login', authLimiter, validate(porterLoginSchema), porterLogin);

// Internal register (first cooperative administrator only)
router.post('/register', registerLimiter, validate(registerSchema), register);

// Get cooperative info (protected)
router.get('/cooperative', authMiddleware, getCooperativeInfo);

module.exports = router;
