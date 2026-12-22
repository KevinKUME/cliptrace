// Daily rate cap per client IP (in-memory; resets at midnight UTC and on restart).
const DAILY_LIMIT = parseInt(process.env.DAILY_LIMIT || '10', 10);

const counts = new Map();

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function prune() {
  const today = todayKey();
  for (const key of counts.keys()) {
    if (!key.startsWith(today)) counts.delete(key);
  }
}

function rateLimit(req, res, next) {
  prune();
  const key = `${todayKey()}|${clientIp(req)}`;
  const used = counts.get(key) || 0;

  req.rateLimit = { limit: DAILY_LIMIT };
  req.registerSearch = async () => {
    const nextCount = (counts.get(key) || 0) + 1;
    counts.set(key, nextCount);
    return Math.max(0, DAILY_LIMIT - nextCount);
  };

  if (used >= DAILY_LIMIT) {
    return res.status(429).json({
      success: false,
      error: `Daily limit reached (${DAILY_LIMIT} searches per IP per day). Resets at midnight UTC.`,
      remaining: 0,
      limit: DAILY_LIMIT
    });
  }

  next();
}

module.exports = { rateLimit, DAILY_LIMIT };
