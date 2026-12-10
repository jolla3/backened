// middlewares/rateLimit.js
//
// Small dependency-free fixed-window rate limiter. It is intentionally
// process-local: it protects authentication and public endpoints from trivial
// abuse. Distributed deployments should additionally enforce limits at the
// edge/load balancer.
const buckets = new Map();

const prune = (now) => {
  if (buckets.size < 5000) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
};

const rateLimit = ({ windowMs = 60_000, max = 60, keyPrefix = 'rl', message } = {}) => {
  return (req, res, next) => {
    const now = Date.now();
    prune(now);

    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    // Include the authenticated actor when available so shared NAT addresses
    // do not lock out all users after one abusive account.
    const actor = req.user?.id ? `:${req.user.id}` : '';
    const key = `${keyPrefix}:${ip}${actor}`;

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;

    const remaining = Math.max(0, max - bucket.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: message || 'Too many requests, please try again later' });
    }

    return next();
  };
};

// Test helper – not used by application code.
rateLimit._reset = () => buckets.clear();

module.exports = rateLimit;
