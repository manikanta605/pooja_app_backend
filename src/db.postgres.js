const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { POOJA_CATEGORIES, POOJA_CATALOG } = require('./catalogSeed');

const connectionString = process.env.DATABASE_URL || '';
if (!connectionString) {
  console.warn('[db.postgres] DATABASE_URL is not set. Set DATABASE_URL in .env before connecting.');
}

const useSsl =
  process.env.PGSSL === 'true' ||
  (connectionString.includes('render.com') && process.env.PGSSL !== 'false');

const pool = new Pool({
  connectionString: connectionString || undefined,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30000,
});

function estimateItemPrice(item, qty) {
  const s = String(item || '').toLowerCase();
  const q = String(qty || '').toLowerCase();
  if (s.includes('saree') || s.includes('vastram') || s.includes('mandapam')) return 350;
  if (s.includes('idol') || s.includes('lingam') || s.includes('kalasham') || s.includes('kundam') || s.includes('vessel') || s.includes('pot') || s.includes('stove')) return 250;
  if (s.includes('ghee')) return q.includes('litre') ? 650 : 220;
  if (s.includes('honey')) return 120;
  if (s.includes('homam wood') || s.includes('homam samagri')) return 180;
  if (s.includes('garland') || s.includes('flower') || s.includes('rose') || s.includes('lotus')) return 100;
  if (s.includes('milk') || s.includes('curd') || s.includes('panchamrutam')) return 70;
  if (s.includes('coconut')) return 120;
  if (s.includes('rice') || s.includes('banana') || s.includes('fruit') || s.includes('sweet') || s.includes('payasam') || s.includes('modak')) return 90;
  return 40;
}

async function query(text, params = []) {
  return pool.query(text, params);
}

async function runTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function initPostgresSchema() {
  const schemaPath = path.join(__dirname, 'schema.postgres.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(sql);

  // Safe migrations for existing databases
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_balance DOUBLE PRECISION NOT NULL DEFAULT 0');
  await pool.query("ALTER TABLE pooja_catalog ADD COLUMN IF NOT EXISTS image_data TEXT DEFAULT ''");
  await pool.query("ALTER TABLE pooja_catalog_items ADD COLUMN IF NOT EXISTS image_data TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending'");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS payment_mode TEXT DEFAULT 'UPI'");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS payment_id TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_lat TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_lng TEXT DEFAULT ''");

  const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM pooja_catalog');
  if ((rows[0]?.cnt || 0) === 0) {
    await runTx(async (client) => {
      for (let i = 0; i < POOJA_CATEGORIES.length; i++) {
        const c = POOJA_CATEGORIES[i];
        await client.query(
          'INSERT INTO pooja_categories (id, en, te, sort_order) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
          [c.id, c.en, c.te, i]
        );
      }
      for (let i = 0; i < POOJA_CATALOG.length; i++) {
        const p = POOJA_CATALOG[i];
        await client.query(
          'INSERT INTO pooja_catalog (id, category, en, te, sort_order) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING',
          [p.id, p.category, p.en, p.te, i]
        );
        for (const it of p.items) {
          await client.query(
            'INSERT INTO pooja_catalog_items (pooja_id, item, qty, te, price, available) VALUES ($1, $2, $3, $4, $5, 1)',
            [p.id, it.item, it.qty, it.te, estimateItemPrice(it.item, it.qty)]
          );
        }
      }
    });
  }
}

async function testConnection() {
  const res = await pool.query('SELECT NOW() AS now');
  return res.rows[0]?.now;
}

module.exports = {
  pool,
  query,
  runTx,
  initPostgresSchema,
  testConnection,
};
