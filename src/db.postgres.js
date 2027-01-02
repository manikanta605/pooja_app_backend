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
  await pool.query('ALTER TABLE pooja_catalog_items ADD COLUMN IF NOT EXISTS mrp DOUBLE PRECISION DEFAULT 0');
  await pool.query('ALTER TABLE pooja_catalog_items ADD COLUMN IF NOT EXISTS discount_price DOUBLE PRECISION DEFAULT 0');
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending'");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS payment_mode TEXT DEFAULT 'UPI'");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS payment_id TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_lat TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_lng TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS assigned_driver TEXT DEFAULT ''");
  await pool.query("ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_notes TEXT DEFAULT ''");
  await pool.query('ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivered_at BIGINT DEFAULT 0');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store_staff (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'store_manager',
      pin TEXT NOT NULL DEFAULT '1234',
      active INTEGER NOT NULL DEFAULT 1,
      created_at BIGINT NOT NULL DEFAULT 0
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store_inventory (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      te TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Samagri',
      image_data TEXT NOT NULL DEFAULT '',
      variants_json TEXT NOT NULL DEFAULT '[]',
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);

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

  await seedMarketingDefaults();
}

async function seedMarketingDefaults() {
  const { rows: bRows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM marketing_banners');
  if ((bRows[0]?.cnt || 0) === 0) {
    const defaultBanners = [
      {
        campaign_id: 'main-brand-launch',
        banner_type: 'brand',
        title_en: 'Your Complete Puja Essentials, Delivered Home.',
        title_te: 'మీ పూజా సామాగ్రి ఇక మీ ఇంటి వద్దకే!',
        description_en: 'Pure, temple-grade samagri, brass diyas and complete kits delivered across Hyderabad.',
        description_te: 'ఒకే చోట మీ పూజా సామాగ్రి',
        cta_text: 'Shop Now',
        cta_url: '/puja-items',
        desktop_image_url: 'assets/images/banners/banner-brand.png',
        mobile_image_url: 'assets/images/banners/banner-brand.png',
        display_order: 1
      },
      {
        campaign_id: 'apartment-community',
        banner_type: 'community',
        title_en: 'Special Offers for Your Apartment Community',
        title_te: 'మీ అపార్ట్‌మెంట్ కమ్యూనిటీకి ప్రత్యేక ఆఫర్లు',
        description_en: 'Exclusive offers and convenient doorstep delivery for apartment residents in Hyderabad.',
        description_te: 'గృహ సముదాయాలకు ప్రత్యేక డిస్కౌంట్లు మరియు డోర్ డెలివరీ',
        cta_text: 'Find Your Community',
        cta_url: '/communities',
        desktop_image_url: 'assets/images/banners/banner-community.png',
        mobile_image_url: 'assets/images/banners/banner-community.png',
        display_order: 2
      },
      {
        campaign_id: 'complete-puja-kits',
        banner_type: 'puja_kit',
        title_en: 'Everything You Need for Your Puja.',
        title_te: 'అన్నీ ఒకేచోట – సంపూర్ణ పూజా కిట్లు',
        description_en: 'Satyanarayana Vratham, Griha Pravesham and Lakshmi Puja kits with every item included.',
        description_te: 'ప్రతి పూజకు స్వచ్ఛమైన సామగ్రి',
        cta_text: 'Explore Puja Kits',
        cta_url: '/puja-kits',
        desktop_image_url: 'assets/images/banners/banner-puja-kit.png',
        mobile_image_url: 'assets/images/banners/banner-puja-kit.png',
        display_order: 3
      },
      {
        campaign_id: 'monthly-subscription',
        banner_type: 'monthly_pack',
        title_en: 'Your Monthly Puja Essentials, Sorted!',
        title_te: 'మీ నెలవారీ పూజా సామాగ్రి ప్యాక్ సిద్ధం!',
        description_en: 'Never run out of camphor, wicks, kumkum, turmeric, or agarbatti.',
        description_te: 'ప్రతి నెలా ఇంటి వద్దకే నాణ్యమైన నిత్య పూజా సామాగ్రి',
        cta_text: 'Explore Monthly Packs',
        cta_url: '/monthly-packs',
        desktop_image_url: 'assets/images/banners/banner-monthly-pack.png',
        mobile_image_url: 'assets/images/banners/banner-monthly-pack.png',
        display_order: 4
      },
      {
        campaign_id: 'festival-specials',
        banner_type: 'festival',
        title_en: 'Celebrate Every Festival with DivyaSamagri.',
        title_te: 'ప్రతి పండుగను దివ్య సామాగ్రితో ఆనందంగా జరుపుకోండి',
        description_en: 'Curated festival kits and checklists for Sankranti, Ugadi, Varalakshmi Vratham and Diwali.',
        description_te: 'పండుగ ప్రత్యేక కిట్లు మరియు సంపూర్ణ సామాగ్రి జాబితా',
        cta_text: 'Explore Festival Kits',
        cta_url: '/festivals',
        desktop_image_url: 'assets/images/banners/banner-festival.png',
        mobile_image_url: 'assets/images/banners/banner-festival.png',
        display_order: 5
      }
    ];
    for (const b of defaultBanners) {
      await pool.query(
        `INSERT INTO marketing_banners
         (campaign_id, banner_type, title_en, title_te, description_en, description_te, cta_text, cta_url, desktop_image_url, mobile_image_url, display_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [b.campaign_id, b.banner_type, b.title_en, b.title_te, b.description_en, b.description_te, b.cta_text, b.cta_url, b.desktop_image_url, b.mobile_image_url, b.display_order]
      );
    }
  }

  const { rows: sRows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM homepage_sections');
  if ((sRows[0]?.cnt || 0) === 0) {
    const defaultSections = [
      { key: 'hero_slider', en: 'Hero Banner Slider', te: 'ప్రధాన బ్యానర్లు', subEn: '', order: 1 },
      { key: 'shop_by_category', en: 'Shop by Category', te: 'విభాగాల వారీగా కొనండి', subEn: 'Everything for your daily and festival pooja', order: 2 },
      { key: 'apartment_promo', en: 'Apartment Community Offers', te: 'అపార్ట్‌మెంట్ కమ్యూనిటీ ఆఫర్లు', subEn: 'Exclusive resident discounts & doorstep delivery in Hyderabad', order: 3 },
      { key: 'popular_puja_kits', en: 'Popular Puja Kits', te: 'ప్రజాదరణ పొందిన పూజా కిట్లు', subEn: 'Click any Puja Kit to view all included items with images', order: 4 },
      { key: 'daily_essentials', en: 'Daily Puja Essentials', te: 'నిత్య పూజా సామాగ్రి', subEn: 'Pure kumkum, turmeric, camphor, wicks, ghee & brassware', order: 5 },
      { key: 'festival_offers', en: 'Festival Special Offers', te: 'పండుగ ప్రత్యేక ఆఫర్లు', subEn: 'Limited-time deals, hand-picked for you', order: 6 },
      { key: 'monthly_packs', en: 'Monthly Subscription Packs', te: 'నెలవారీ పూజా ప్యాక్‌లు', subEn: 'Your monthly puja essentials delivered on schedule', order: 7 },
      { key: 'why_divyasamagri', en: 'Why Choose DivyaSamagri', te: 'దివ్య సామాగ్రి ఎందుకు?', subEn: 'Pure & Authentic Puja Essentials from trusted makers', order: 8 },
      { key: 'testimonials', en: 'Loved by Devotees', te: 'భక్తుల అభిప్రాయాలు', subEn: 'What families, associations and priests say', order: 9 },
      { key: 'faqs', en: 'Frequently Asked Questions', te: 'తరచుగా అడిగే ప్రశ్నలు', subEn: 'Answers about delivery, apartment offers and puja kits', order: 10 }
    ];
    for (const s of defaultSections) {
      await pool.query(
        `INSERT INTO homepage_sections (section_key, title_en, title_te, subtitle_en, display_order)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (section_key) DO NOTHING`,
        [s.key, s.en, s.te, s.subEn, s.order]
      );
    }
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
