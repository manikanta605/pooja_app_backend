-- PujaDiary PostgreSQL Schema (mirrors SQLite schema in server/src/db.js)

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  email TEXT DEFAULT '',
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  addr TEXT DEFAULT '',
  locations TEXT DEFAULT '',
  notify INTEGER DEFAULT 1,
  lang TEXT DEFAULT 'te',
  sub_active INTEGER DEFAULT 0,
  sub_plan TEXT DEFAULT 'yearly_1299',
  sub_expires_at TEXT DEFAULT '',
  referral_code TEXT UNIQUE,
  referred_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  wallet_balance DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
  ON users(email)
  WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS password_resets (
  email TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS puja_types (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  UNIQUE(user_id, name)
);

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  gotram TEXT DEFAULT '-',
  addr TEXT DEFAULT '-',
  family TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cid INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  addr TEXT NOT NULL,
  total DOUBLE PRECISION NOT NULL,
  adv DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK(status IN ('upcoming','completed','cancelled')),
  notes TEXT DEFAULT '',
  items_json TEXT DEFAULT '[]',
  share_token TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS samagri (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  puja TEXT NOT NULL,
  name TEXT NOT NULL,
  qty TEXT NOT NULL DEFAULT '1',
  done INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('income','expense')),
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('Cash','UPI','Bank')),
  date TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reminders (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS rituals (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  gotram TEXT DEFAULT '-',
  type TEXT NOT NULL,
  date TEXT NOT NULL,
  tithi TEXT DEFAULT '-',
  reminder_date TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stock (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  qty DOUBLE PRECISION NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT 'pcs',
  min_qty DOUBLE PRECISION NOT NULL DEFAULT 3
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type TEXT NOT NULL CHECK(type IN ('commission','withdrawal')),
  amount DOUBLE PRECISION NOT NULL,
  note TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pooja_categories (
  id TEXT PRIMARY KEY,
  en TEXT NOT NULL,
  te TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pooja_catalog (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL REFERENCES pooja_categories(id) ON DELETE CASCADE,
  en TEXT NOT NULL,
  te TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  image_data TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS pooja_catalog_items (
  id SERIAL PRIMARY KEY,
  pooja_id TEXT NOT NULL REFERENCES pooja_catalog(id) ON DELETE CASCADE,
  item TEXT NOT NULL,
  qty TEXT NOT NULL,
  te TEXT NOT NULL,
  price DOUBLE PRECISION NOT NULL DEFAULT 30,
  available INTEGER NOT NULL DEFAULT 1,
  image_data TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS web_customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  email TEXT DEFAULT '',
  password_hash TEXT NOT NULL,
  address TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'direct',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS samagri_checks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_key)
);

CREATE TABLE IF NOT EXISTS shared_lists (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pooja_type TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS store_orders (
  id SERIAL PRIMARY KEY,
  token TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  web_customer_id INTEGER REFERENCES web_customers(id) ON DELETE SET NULL,
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL,
  pooja_type TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  missing_items_json TEXT NOT NULL DEFAULT '[]',
  total_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'ayyagaru_link',
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  payment_status TEXT NOT NULL DEFAULT 'pending',
  payment_mode TEXT DEFAULT 'UPI',
  payment_id TEXT DEFAULT '',
  delivery_lat TEXT DEFAULT '',
  delivery_lng TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feedbacks (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'feedback',
  rating INTEGER NOT NULL DEFAULT 5,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================================
-- DivyaSamagri Marketing, Banners, Communities, Festivals, Coupons & Analytics
-- ============================================================================

CREATE TABLE IF NOT EXISTS marketing_banners (
  id SERIAL PRIMARY KEY,
  campaign_id TEXT NOT NULL DEFAULT '',
  banner_type TEXT NOT NULL DEFAULT 'brand',
  title_en TEXT NOT NULL,
  title_te TEXT DEFAULT '',
  description_en TEXT DEFAULT '',
  description_te TEXT DEFAULT '',
  cta_text TEXT NOT NULL DEFAULT 'Shop Now',
  cta_url TEXT NOT NULL DEFAULT '/puja-items',
  desktop_image_url TEXT NOT NULL DEFAULT '',
  mobile_image_url TEXT NOT NULL DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  show_desktop BOOLEAN NOT NULL DEFAULT TRUE,
  show_mobile BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ DEFAULT NULL,
  ends_at TIMESTAMPTZ DEFAULT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketing_banners_active_order
  ON marketing_banners(is_active, display_order);

CREATE TABLE IF NOT EXISTS homepage_sections (
  id SERIAL PRIMARY KEY,
  section_key TEXT NOT NULL UNIQUE,
  title_en TEXT NOT NULL,
  title_te TEXT DEFAULT '',
  subtitle_en TEXT DEFAULT '',
  subtitle_te TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_homepage_sections_order
  ON homepage_sections(is_active, display_order);

CREATE TABLE IF NOT EXISTS communities (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  locality TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT 'Hyderabad',
  pincode TEXT DEFAULT '',
  address TEXT DEFAULT '',
  total_flats INTEGER DEFAULT 0,
  contact_person TEXT DEFAULT '',
  contact_phone TEXT DEFAULT '',
  contact_email TEXT DEFAULT '',
  preferred_contact TEXT DEFAULT 'phone',
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  banner_image_url TEXT DEFAULT '',
  promo_headline TEXT DEFAULT '',
  promo_description TEXT DEFAULT '',
  coupon_code TEXT DEFAULT '',
  delivery_available BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ DEFAULT NULL,
  ends_at TIMESTAMPTZ DEFAULT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_communities_status_locality
  ON communities(status, locality, is_active);

CREATE TABLE IF NOT EXISTS festival_campaigns (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name_en TEXT NOT NULL,
  name_te TEXT DEFAULT '',
  intro_en TEXT DEFAULT '',
  intro_te TEXT DEFAULT '',
  hero_image_url TEXT DEFAULT '',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  product_ids_json TEXT NOT NULL DEFAULT '[]',
  kit_ids_json TEXT NOT NULL DEFAULT '[]',
  offer_text TEXT DEFAULT '',
  discount_percent DOUBLE PRECISION NOT NULL DEFAULT 0,
  faqs_json TEXT NOT NULL DEFAULT '[]',
  starts_at TIMESTAMPTZ DEFAULT NULL,
  ends_at TIMESTAMPTZ DEFAULT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  seo_title TEXT DEFAULT '',
  seo_description TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS landing_pages (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title_en TEXT NOT NULL,
  title_te TEXT DEFAULT '',
  hero_image_url TEXT DEFAULT '',
  content_json TEXT NOT NULL DEFAULT '{}',
  seo_title TEXT DEFAULT '',
  seo_description TEXT DEFAULT '',
  og_image_url TEXT DEFAULT '',
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  published_at TIMESTAMPTZ DEFAULT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketing_coupons (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  discount_type TEXT NOT NULL DEFAULT 'percent' CHECK(discount_type IN ('percent','fixed')),
  discount_value DOUBLE PRECISION NOT NULL DEFAULT 0,
  min_order_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  max_discount_amount DOUBLE PRECISION DEFAULT NULL,
  first_order_only BOOLEAN NOT NULL DEFAULT FALSE,
  community_id INTEGER REFERENCES communities(id) ON DELETE SET NULL,
  usage_limit INTEGER DEFAULT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  starts_at TIMESTAMPTZ DEFAULT NULL,
  ends_at TIMESTAMPTZ DEFAULT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketing_leads (
  id SERIAL PRIMARY KEY,
  enquiry_type TEXT NOT NULL DEFAULT 'apartment',
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT DEFAULT '',
  organization_name TEXT DEFAULT '',
  locality TEXT DEFAULT '',
  message TEXT DEFAULT '',
  consent BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'New' CHECK(status IN ('New','Contacted','Meeting Scheduled','Interested','Converted','Not Interested')),
  assigned_to TEXT DEFAULT '',
  notes_json TEXT NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketing_leads_status
  ON marketing_leads(status, enquiry_type, created_at DESC);

CREATE TABLE IF NOT EXISTS marketing_events (
  id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  campaign_id TEXT DEFAULT '',
  banner_id INTEGER REFERENCES marketing_banners(id) ON DELETE SET NULL,
  landing_page_id INTEGER REFERENCES landing_pages(id) ON DELETE SET NULL,
  community_id INTEGER REFERENCES communities(id) ON DELETE SET NULL,
  order_id INTEGER REFERENCES store_orders(id) ON DELETE SET NULL,
  session_id TEXT DEFAULT '',
  customer_id INTEGER REFERENCES web_customers(id) ON DELETE SET NULL,
  referrer TEXT DEFAULT '',
  utm_source TEXT DEFAULT '',
  utm_medium TEXT DEFAULT '',
  utm_campaign TEXT DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketing_events_type_created
  ON marketing_events(event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_marketing_events_banner
  ON marketing_events(banner_id, event_type);

CREATE INDEX IF NOT EXISTS idx_marketing_events_campaign
  ON marketing_events(campaign_id, event_type);

CREATE UNIQUE INDEX IF NOT EXISTS idx_marketing_events_unique_purchase
  ON marketing_events(event_type, order_id)
  WHERE event_type = 'purchase_completed' AND order_id IS NOT NULL;
