const fs = require('node:fs');
const path = require('node:path');

// Load local .env if present (without overwriting platform env vars like Render)
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { initPostgresSchema, testConnection } = require('./db.postgres');
const authRoutes = require('./routes/auth');
const apiRoutes = require('./routes/api');
const storeWebRoutes = require('./routes/storeWeb');
const razorpayRoutes = require('./routes/razorpay');
const marketingRoutes = require('./routes/marketing');

const app = express();
const PORT = Number(process.env.PORT) || 4000;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.get('/api/health', async (_req, res) => {
  try {
    const dbTime = await testConnection();
    res.json({ ok: true, db: 'postgresql', dbTime, time: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, db: 'postgresql', error: err.message });
  }
});

const angularStoreDir = path.join(__dirname, '..', 'public', 'store');
if (fs.existsSync(angularStoreDir)) {
  app.use('/store', express.static(angularStoreDir));
}

const frontendDir = path.join(__dirname, '..', '..', 'frontend');
if (fs.existsSync(frontendDir)) {
  app.use(express.static(frontendDir));
}

const uploadsDir = path.join(__dirname, '..', 'public', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

app.use('/', storeWebRoutes);
app.use('/api/auth', authRoutes);
app.use('/api', razorpayRoutes);
app.use('/api', marketingRoutes);
app.use('/api', apiRoutes);

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

if (require.main === module) {
  initPostgresSchema()
    .then(() => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`PujaDiary API server (PostgreSQL) listening on http://0.0.0.0:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to initialize PostgreSQL:', err);
      process.exit(1);
    });
}

module.exports = app;
