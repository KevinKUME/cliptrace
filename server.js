const path = require('path');
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { DAILY_LIMIT } = require('./middleware/rateLimit');
const analyzeRoute = require('./routes/analyze');

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const { isConfigured: aiIsConfigured } = require('./utils/ai');
const aiConfigured = aiIsConfigured();

// Behind a tunnel/reverse proxy, trust X-Forwarded-For for per-IP caps.
app.set('trust proxy', process.env.TRUST_PROXY === '0' ? false : 1);

// ─── CORS ────────────────────────────────────────────────────────────────────
const allowedOrigins = [
  process.env.ALLOWED_ORIGIN || 'https://cliptrace.pointwoebegone.com',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
].filter(Boolean);

app.use(cors({
  origin: function(origin, callback) {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));

// ─── Security headers ────────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// ─── Body parsing ────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10kb' }));

// ─── Request logging (dev) ───────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'production') {
  app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    next();
  });
}

// ─── API routes ──────────────────────────────────────────────────────────────
app.use('/api/analyze', analyzeRoute);

// ─── Frontend (static single-page app) ──────────────────────────────────────
app.use(express.static(PUBLIC_DIR));
app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// ─── Health check ────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'ClipTrace API',
    version: '3.2.0',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    ai: aiConfigured ? 'configured' : 'missing-key',
    dailyLimit: DAILY_LIMIT
  });
});

// ─── API 404 handler ─────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// ─── Global error handler ────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[server] Unhandled error:', err.message);
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'CORS not allowed' });
  }
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ───────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`ClipTrace API v3.1.0 running on port ${PORT}`);
  console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`   AI: ${aiConfigured ? 'NVIDIA NIM configured' : 'NVIDIA_API_KEY missing'}`);
  console.log(`   Daily limit: ${DAILY_LIMIT} per IP`);
  console.log(`   CORS origins: ${allowedOrigins.join(', ')}`);
});

module.exports = app;
