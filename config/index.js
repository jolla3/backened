require('dotenv').config();

const parseOrigins = (value) =>
  String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const defaultOrigins = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173'
];

module.exports = {
  DB_URL: process.env.DB_URL,
  REDIS_URL: process.env.REDIS_URL,
  JWT_SECRET: process.env.JWT_SECRET,
  HMAC_SECRET: process.env.HMAC_SECRET,
  SMS_API_KEY: process.env.SMS_API_KEY,
  PORT: process.env.PORT || 3000,
  NODE_ENV: process.env.NODE_ENV,
  // Comma-separated list of browser origins allowed to call the API/Socket.IO.
  CORS_ORIGINS: parseOrigins(process.env.CORS_ORIGINS || process.env.FRONTEND_URL).length
    ? parseOrigins(process.env.CORS_ORIGINS || process.env.FRONTEND_URL)
    : defaultOrigins
};