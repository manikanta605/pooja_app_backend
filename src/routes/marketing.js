const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { query, runTx } = require('../db.postgres');

const router = express.Router();
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const UPLOAD_DIR = path.join(__dirname, '..', '..', 'public', 'uploads', 'marketing');

function requireAdmin(req, res, next) {
  const configuredKey = process.env.ADMIN_API_KEY || '';
  if (!configuredKey) return next();
  const provided = req.headers['x-admin-key'] || '';
  if (provided === configuredKey) return next();
  return res.status(403).json({ error: 'Admin authorization required' });
}

function cleanStr(val, max = 500) {
  return String(val ?? '').trim().slice(0, max);
}

function cleanOptionalDate(val) {
  if (!val) return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ============================================================================
// Public Marketing Endpoints
// ============================================================================

router.get('/marketing/home-config', asyncHandler(async (_req, res) => {
  const [{ rows: banners }, { rows: sections }] = await Promise.all([
    query(
      `SELECT id, campaign_id AS "campaignId", banner_type AS "bannerType",
              title_en AS "titleEn", title_te AS "titleTe",
              description_en AS "descriptionEn", description_te AS "descriptionTe",
              cta_text AS "ctaText", cta_url AS "ctaUrl",
              desktop_image_url AS "desktopImageUrl", mobile_image_url AS "mobileImageUrl",
              display_order AS "displayOrder", is_active AS "isActive",
              show_desktop AS "showDesktop", show_mobile AS "showMobile",
              starts_at AS "startsAt", ends_at AS "endsAt"
       FROM marketing_banners
       WHERE is_active = TRUE
         AND (starts_at IS NULL OR starts_at <= NOW())
         AND (ends_at IS NULL OR ends_at >= NOW())
       ORDER BY display_order ASC, id ASC`
    ),
    query(
      `SELECT id, section_key AS "sectionKey", title_en AS "titleEn", title_te AS "titleTe",
              subtitle_en AS "subtitleEn", subtitle_te AS "subtitleTe",
              image_url AS "imageUrl", config_json AS "configJson",
              display_order AS "displayOrder", is_active AS "isActive"
       FROM homepage_sections
       WHERE is_active = TRUE
       ORDER BY display_order ASC, id ASC`
    )
  ]);

  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json({ banners, sections });
}));

const ALLOWED_EVENTS = new Set([
  'banner_view',
  'banner_click',
  'landing_page_view',
  'community_selected',
  'coupon_applied',
  'product_view',
  'add_to_cart',
  'checkout_started',
  'purchase_completed'
]);

router.post('/marketing/events', asyncHandler(async (req, res) => {
  const eventType = cleanStr(req.body?.eventType, 64);
  if (!ALLOWED_EVENTS.has(eventType)) {
    return res.status(400).json({ error: 'Invalid eventType' });
  }

  const campaignId = cleanStr(req.body?.campaignId, 120);
  const bannerId = req.body?.bannerId ? Number(req.body.bannerId) : null;
  const landingPageId = req.body?.landingPageId ? Number(req.body.landingPageId) : null;
  const communityId = req.body?.communityId ? Number(req.body.communityId) : null;
  const orderId = req.body?.orderId ? Number(req.body.orderId) : null;
  const sessionId = cleanStr(req.body?.sessionId, 120);
  const customerId = req.body?.customerId ? Number(req.body.customerId) : null;
  const referrer = cleanStr(req.body?.referrer, 300);
  const utmSource = cleanStr(req.body?.utmSource, 100);
  const utmMedium = cleanStr(req.body?.utmMedium, 100);
  const utmCampaign = cleanStr(req.body?.utmCampaign, 120);
  const metadataJson = JSON.stringify(req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : {});

  await query(
    `INSERT INTO marketing_events
      (event_type, campaign_id, banner_id, landing_page_id, community_id, order_id, session_id, customer_id, referrer, utm_source, utm_medium, utm_campaign, metadata_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT DO NOTHING`,
    [eventType, campaignId, bannerId, landingPageId, communityId, orderId, sessionId, customerId, referrer, utmSource, utmMedium, utmCampaign, metadataJson]
  );

  res.status(201).json({ ok: true });
}));

// ============================================================================
// Admin Marketing Endpoints (Phase 1: Upload, Banners, Homepage Sections)
// ============================================================================

router.post('/admin/marketing/upload', requireAdmin, asyncHandler(async (req, res) => {
  const dataUrl = String(req.body?.dataUrl || '');
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    return res.status(400).json({ error: 'Only PNG, JPEG, WEBP, or SVG base64 images are allowed' });
  }

  const extRaw = match[1].toLowerCase();
  const ext = extRaw === 'jpeg' ? 'jpg' : extRaw === 'svg+xml' ? 'svg' : extRaw;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) {
    return res.status(400).json({ error: 'Image size must be 3MB or less' });
  }

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const filename = `banner-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
  res.status(201).json({ ok: true, url: `/uploads/marketing/${filename}` });
}));

router.get('/admin/marketing/banners', requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT b.id, b.campaign_id AS "campaignId", b.banner_type AS "bannerType",
            b.title_en AS "titleEn", b.title_te AS "titleTe",
            b.description_en AS "descriptionEn", b.description_te AS "descriptionTe",
            b.cta_text AS "ctaText", b.cta_url AS "ctaUrl",
            b.desktop_image_url AS "desktopImageUrl", b.mobile_image_url AS "mobileImageUrl",
            b.display_order AS "displayOrder", b.is_active AS "isActive",
            b.show_desktop AS "showDesktop", b.show_mobile AS "showMobile",
            b.starts_at AS "startsAt", b.ends_at AS "endsAt",
            b.created_at AS "createdAt", b.updated_at AS "updatedAt",
            COALESCE(SUM(CASE WHEN e.event_type = 'banner_view' THEN 1 ELSE 0 END), 0)::int AS impressions,
            COALESCE(SUM(CASE WHEN e.event_type = 'banner_click' THEN 1 ELSE 0 END), 0)::int AS clicks
     FROM marketing_banners b
     LEFT JOIN marketing_events e ON e.banner_id = b.id
     GROUP BY b.id
     ORDER BY b.display_order ASC, b.id ASC`
  );
  res.json({ banners: rows });
}));

router.post('/admin/marketing/banners', requireAdmin, asyncHandler(async (req, res) => {
  const titleEn = cleanStr(req.body?.titleEn, 200);
  if (titleEn.length < 2) return res.status(400).json({ error: 'English headline is required' });

  const startsAt = cleanOptionalDate(req.body?.startsAt);
  const endsAt = cleanOptionalDate(req.body?.endsAt);
  if (startsAt && endsAt && new Date(endsAt) < new Date(startsAt)) {
    return res.status(400).json({ error: 'End date must be after start date' });
  }

  const { rows } = await query(
    `INSERT INTO marketing_banners
      (campaign_id, banner_type, title_en, title_te, description_en, description_te, cta_text, cta_url, desktop_image_url, mobile_image_url, display_order, is_active, show_desktop, show_mobile, starts_at, ends_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     RETURNING id`,
    [
      cleanStr(req.body?.campaignId, 100),
      cleanStr(req.body?.bannerType || 'brand', 40),
      titleEn,
      cleanStr(req.body?.titleTe, 200),
      cleanStr(req.body?.descriptionEn, 500),
      cleanStr(req.body?.descriptionTe, 500),
      cleanStr(req.body?.ctaText || 'Shop Now', 80),
      cleanStr(req.body?.ctaUrl || '/puja-items', 250),
      cleanStr(req.body?.desktopImageUrl, 500),
      cleanStr(req.body?.mobileImageUrl, 500),
      Number(req.body?.displayOrder) || 0,
      req.body?.isActive !== false,
      req.body?.showDesktop !== false,
      req.body?.showMobile !== false,
      startsAt,
      endsAt
    ]
  );
  res.status(201).json({ ok: true, id: rows[0].id });
}));

router.put('/admin/marketing/banners/reorder', requireAdmin, asyncHandler(async (req, res) => {
  const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds.map(Number).filter(Boolean) : [];
  await runTx(async (client) => {
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query('UPDATE marketing_banners SET display_order = $1, updated_at = NOW() WHERE id = $2', [i + 1, orderedIds[i]]);
    }
  });
  res.json({ ok: true });
}));

router.put('/admin/marketing/banners/:id', requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const titleEn = cleanStr(req.body?.titleEn, 200);
  if (!id || titleEn.length < 2) return res.status(400).json({ error: 'Valid banner ID and English headline required' });

  const startsAt = cleanOptionalDate(req.body?.startsAt);
  const endsAt = cleanOptionalDate(req.body?.endsAt);
  if (startsAt && endsAt && new Date(endsAt) < new Date(startsAt)) {
    return res.status(400).json({ error: 'End date must be after start date' });
  }

  await query(
    `UPDATE marketing_banners
     SET campaign_id = $1, banner_type = $2, title_en = $3, title_te = $4,
         description_en = $5, description_te = $6, cta_text = $7, cta_url = $8,
         desktop_image_url = $9, mobile_image_url = $10, display_order = $11,
         is_active = $12, show_desktop = $13, show_mobile = $14,
         starts_at = $15, ends_at = $16, updated_at = NOW()
     WHERE id = $17`,
    [
      cleanStr(req.body?.campaignId, 100),
      cleanStr(req.body?.bannerType || 'brand', 40),
      titleEn,
      cleanStr(req.body?.titleTe, 200),
      cleanStr(req.body?.descriptionEn, 500),
      cleanStr(req.body?.descriptionTe, 500),
      cleanStr(req.body?.ctaText || 'Shop Now', 80),
      cleanStr(req.body?.ctaUrl || '/puja-items', 250),
      cleanStr(req.body?.desktopImageUrl, 500),
      cleanStr(req.body?.mobileImageUrl, 500),
      Number(req.body?.displayOrder) || 0,
      req.body?.isActive !== false,
      req.body?.showDesktop !== false,
      req.body?.showMobile !== false,
      startsAt,
      endsAt,
      id
    ]
  );
  res.json({ ok: true });
}));

router.delete('/admin/marketing/banners/:id', requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await query('DELETE FROM marketing_banners WHERE id = $1', [id]);
  res.json({ ok: true });
}));

router.get('/admin/marketing/sections', requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT id, section_key AS "sectionKey", title_en AS "titleEn", title_te AS "titleTe",
            subtitle_en AS "subtitleEn", subtitle_te AS "subtitleTe",
            image_url AS "imageUrl", config_json AS "configJson",
            display_order AS "displayOrder", is_active AS "isActive"
     FROM homepage_sections
     ORDER BY display_order ASC, id ASC`
  );
  res.json({ sections: rows });
}));

router.put('/admin/marketing/sections/reorder', requireAdmin, asyncHandler(async (req, res) => {
  const orderedIds = Array.isArray(req.body?.orderedIds) ? req.body.orderedIds.map(Number).filter(Boolean) : [];
  await runTx(async (client) => {
    for (let i = 0; i < orderedIds.length; i++) {
      await client.query('UPDATE homepage_sections SET display_order = $1, updated_at = NOW() WHERE id = $2', [i + 1, orderedIds[i]]);
    }
  });
  res.json({ ok: true });
}));

router.put('/admin/marketing/sections/:id', requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid section ID' });
  await query(
    `UPDATE homepage_sections
     SET title_en = $1, title_te = $2, subtitle_en = $3, subtitle_te = $4,
         image_url = $5, config_json = $6, display_order = $7, is_active = $8, updated_at = NOW()
     WHERE id = $9`,
    [
      cleanStr(req.body?.titleEn, 200),
      cleanStr(req.body?.titleTe, 200),
      cleanStr(req.body?.subtitleEn, 300),
      cleanStr(req.body?.subtitleTe, 300),
      cleanStr(req.body?.imageUrl, 500),
      typeof req.body?.configJson === 'string' ? req.body.configJson : JSON.stringify(req.body?.configJson || {}),
      Number(req.body?.displayOrder) || 0,
      req.body?.isActive !== false,
      id
    ]
  );
  res.json({ ok: true });
}));

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

// ============================================================================
// Public Community Endpoints (Phase 2)
// ============================================================================

router.get('/marketing/communities', asyncHandler(async (req, res) => {
  const q = cleanStr(req.query?.q, 100).toLowerCase();
  const locality = cleanStr(req.query?.locality, 100).toLowerCase();

  const { rows } = await query(
    `SELECT c.id, c.slug, c.name, c.locality, c.city, c.pincode, c.total_flats AS "totalFlats",
            c.banner_image_url AS "bannerImageUrl", c.promo_headline AS "promoHeadline",
            c.promo_description AS "promoDescription", c.coupon_code AS "couponCode",
            c.delivery_available AS "deliveryAvailable", c.starts_at AS "startsAt", c.ends_at AS "endsAt",
            mc.discount_type AS "discountType", mc.discount_value AS "discountValue",
            mc.min_order_amount AS "minOrderAmount", mc.first_order_only AS "firstOrderOnly"
     FROM communities c
     LEFT JOIN marketing_coupons mc ON UPPER(mc.code) = UPPER(c.coupon_code) AND mc.is_active = TRUE
     WHERE c.status = 'approved'
       AND c.is_active = TRUE
       AND (c.starts_at IS NULL OR c.starts_at <= NOW())
       AND (c.ends_at IS NULL OR c.ends_at >= NOW())
     ORDER BY c.name ASC`
  );

  const filtered = rows.filter((r) => {
    const matchQ = !q || (r.name + ' ' + r.locality + ' ' + r.pincode).toLowerCase().includes(q);
    const matchLoc = !locality || r.locality.toLowerCase() === locality;
    return matchQ && matchLoc;
  });

  const localities = Array.from(new Set(rows.map((r) => r.locality).filter(Boolean))).sort();
  res.json({ communities: filtered, localities });
}));

router.get('/marketing/communities/:slug', asyncHandler(async (req, res) => {
  const slug = cleanStr(req.params.slug, 100).toLowerCase();
  const { rows } = await query(
    `SELECT c.id, c.slug, c.name, c.locality, c.city, c.pincode, c.address, c.total_flats AS "totalFlats",
            c.banner_image_url AS "bannerImageUrl", c.promo_headline AS "promoHeadline",
            c.promo_description AS "promoDescription", c.coupon_code AS "couponCode",
            c.delivery_available AS "deliveryAvailable", c.starts_at AS "startsAt", c.ends_at AS "endsAt",
            mc.discount_type AS "discountType", mc.discount_value AS "discountValue",
            mc.min_order_amount AS "minOrderAmount", mc.first_order_only AS "firstOrderOnly"
     FROM communities c
     LEFT JOIN marketing_coupons mc ON UPPER(mc.code) = UPPER(c.coupon_code) AND mc.is_active = TRUE
     WHERE c.slug = $1
       AND c.status = 'approved'
       AND c.is_active = TRUE
       AND (c.starts_at IS NULL OR c.starts_at <= NOW())
       AND (c.ends_at IS NULL OR c.ends_at >= NOW())`,
    [slug]
  );

  if (!rows[0]) return res.status(404).json({ error: 'Community not found' });
  res.json({ community: rows[0] });
}));

router.post('/marketing/communities/register', asyncHandler(async (req, res) => {
  const name = cleanStr(req.body?.name, 160);
  const address = cleanStr(req.body?.address, 300);
  const locality = cleanStr(req.body?.locality, 120);
  const city = cleanStr(req.body?.city || 'Hyderabad', 80);
  const pincode = cleanStr(req.body?.pincode, 12);
  const totalFlats = Number(req.body?.totalFlats) || 0;
  const contactPerson = cleanStr(req.body?.contactPerson, 120);
  const contactPhone = String(req.body?.contactPhone || '').replace(/\D/g, '').slice(0, 15);
  const contactEmail = cleanStr(req.body?.contactEmail, 160).toLowerCase();
  const preferredContact = cleanStr(req.body?.preferredContact || 'phone', 40);
  const notes = cleanStr(req.body?.notes, 500);

  if (name.length < 3 || locality.length < 2 || contactPerson.length < 2 || !/^[6-9]\d{9}$/.test(contactPhone)) {
    return res.status(400).json({ error: 'Please provide apartment name, locality, contact person, and a valid 10-digit mobile number.' });
  }

  let baseSlug = slugify(name) || `community-${Date.now()}`;
  const { rows: dup } = await query('SELECT id FROM communities WHERE slug = $1', [baseSlug]);
  if (dup[0]) {
    baseSlug = `${baseSlug}-${crypto.randomBytes(2).toString('hex')}`;
  }

  const { rows } = await query(
    `INSERT INTO communities
      (slug, name, locality, city, pincode, address, total_flats, contact_person, contact_phone, contact_email, preferred_contact, notes, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending')
     RETURNING id, slug, name, status`,
    [baseSlug, name, locality, city, pincode, address, totalFlats, contactPerson, contactPhone, contactEmail, preferredContact, notes]
  );

  res.status(201).json({
    ok: true,
    community: rows[0],
    message: 'Community registration submitted for admin review.'
  });
}));

router.post('/marketing/leads', asyncHandler(async (req, res) => {
  const enquiryType = cleanStr(req.body?.enquiryType || 'monthly_pack', 60);
  const name = cleanStr(req.body?.name, 120);
  const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(0, 15);
  const email = cleanStr(req.body?.email, 160).toLowerCase();
  const organizationName = cleanStr(req.body?.organizationName, 160);
  const locality = cleanStr(req.body?.locality, 120);
  const message = cleanStr(req.body?.message, 600);
  const consent = Boolean(req.body?.consent);

  if (name.length < 2 || !/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Please enter a valid name and 10-digit mobile number.' });
  }
  if (!consent) {
    return res.status(400).json({ error: 'Please confirm consent so our team can contact you.' });
  }

  const { rows } = await query(
    `INSERT INTO marketing_leads (enquiry_type, name, phone, email, organization_name, locality, message, consent, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'New')
     RETURNING id, status`,
    [enquiryType, name, phone, email, organizationName, locality, message, consent]
  );

  res.status(201).json({
    ok: true,
    lead: rows[0],
    message: 'Thank you! Our Hyderabad team will contact you shortly to confirm your monthly delivery schedule.'
  });
}));

// ============================================================================
// Admin Community Management Endpoints (Phase 2)
// ============================================================================

router.get('/admin/marketing/communities', requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT c.id, c.slug, c.name, c.locality, c.city, c.pincode, c.address, c.total_flats AS "totalFlats",
            c.contact_person AS "contactPerson", c.contact_phone AS "contactPhone",
            c.contact_email AS "contactEmail", c.preferred_contact AS "preferredContact", c.notes,
            c.status, c.banner_image_url AS "bannerImageUrl", c.promo_headline AS "promoHeadline",
            c.promo_description AS "promoDescription", c.coupon_code AS "couponCode",
            c.delivery_available AS "deliveryAvailable", c.starts_at AS "startsAt", c.ends_at AS "endsAt",
            c.is_active AS "isActive", c.created_at AS "createdAt",
            COALESCE(COUNT(e.id), 0)::int AS views
     FROM communities c
     LEFT JOIN marketing_events e ON e.community_id = c.id AND e.event_type = 'community_selected'
     GROUP BY c.id
     ORDER BY CASE c.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, c.created_at DESC`
  );
  res.json({ communities: rows });
}));

router.put('/admin/marketing/communities/:id', requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid community ID' });

  const startsAt = cleanOptionalDate(req.body?.startsAt);
  const endsAt = cleanOptionalDate(req.body?.endsAt);
  if (startsAt && endsAt && new Date(endsAt) < new Date(startsAt)) {
    return res.status(400).json({ error: 'End date must be after start date' });
  }

  const couponCode = cleanStr(req.body?.couponCode, 40).toUpperCase();
  await query(
    `UPDATE communities
     SET name = $1, locality = $2, city = $3, pincode = $4, address = $5, total_flats = $6,
         banner_image_url = $7, promo_headline = $8, promo_description = $9, coupon_code = $10,
         delivery_available = $11, starts_at = $12, ends_at = $13, is_active = $14, updated_at = NOW()
     WHERE id = $15`,
    [
      cleanStr(req.body?.name, 160),
      cleanStr(req.body?.locality, 120),
      cleanStr(req.body?.city || 'Hyderabad', 80),
      cleanStr(req.body?.pincode, 12),
      cleanStr(req.body?.address, 300),
      Number(req.body?.totalFlats) || 0,
      cleanStr(req.body?.bannerImageUrl, 500),
      cleanStr(req.body?.promoHeadline, 200),
      cleanStr(req.body?.promoDescription, 500),
      couponCode,
      req.body?.deliveryAvailable !== false,
      startsAt,
      endsAt,
      req.body?.isActive !== false,
      id
    ]
  );

  if (couponCode) {
    const discountValue = Number(req.body?.discountValue) || 10;
    await query(
      `INSERT INTO marketing_coupons (code, discount_type, discount_value, min_order_amount, first_order_only, community_id, is_active)
       VALUES ($1, 'percent', $2, 299, FALSE, $3, TRUE)
       ON CONFLICT (code) DO UPDATE SET community_id = EXCLUDED.community_id, updated_at = NOW()`,
      [couponCode, discountValue, id]
    );
  }

  res.json({ ok: true });
}));

router.patch('/admin/marketing/communities/:id/status', requireAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const status = cleanStr(req.body?.status, 20);
  if (!id || !['pending', 'approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  await query('UPDATE communities SET status = $1, updated_at = NOW() WHERE id = $2', [status, id]);
  res.json({ ok: true });
}));

module.exports = router;
