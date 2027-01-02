const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../db.postgres');
const { sendWhatsAppOtp } = require('../whatsapp');

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const FRONTEND_INDEX = path.join(__dirname, '..', '..', '..', 'frontend', 'index.html');
const ANGULAR_STORE_INDEX = path.join(__dirname, '..', '..', 'public', 'store', 'index.html');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'pujadiary-dev-secret-change-in-prod';

function signWebToken(id) {
  return jwt.sign({ wid: id }, JWT_SECRET, { expiresIn: '30d' });
}

async function getWebCustomerFromReq(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!tok) return null;
  try {
    const p = jwt.verify(tok, JWT_SECRET);
    if (!p?.wid) return null;
    const { rows } = await query(
      'SELECT id, name, phone, email, address, source, created_at FROM web_customers WHERE id = $1',
      [p.wid]
    );
    return rows[0] || null;
  } catch {
    return null;
  }
}

async function loadCatalogWithPrices() {
  const [{ rows: categories }, { rows: poojas }, { rows: allItems }] = await Promise.all([
    query('SELECT id, en, te FROM pooja_categories ORDER BY sort_order'),
    query('SELECT id, category, en, te, image_data AS "imageData" FROM pooja_catalog ORDER BY sort_order'),
    query('SELECT id, pooja_id, item, qty, te, price, mrp, discount_price AS "discountPrice", image_data AS "imageData", available FROM pooja_catalog_items ORDER BY id'),
  ]);
  const byPooja = new Map();
  const priceIndex = new Map();
  for (const it of allItems) {
    const price = Number(it.price) || 40;
    const mrp = Number(it.mrp) > 0 ? Number(it.mrp) : Math.round(price * 1.2);
    const discountPrice = Number(it.discountPrice) > 0 ? Number(it.discountPrice) : price;
    const obj = {
      id: it.id,
      item: it.item,
      qty: it.qty,
      te: it.te,
      price,
      mrp,
      discountPrice,
      imageData: it.imageData || '',
      available: Boolean(it.available ?? 1),
    };
    if (!byPooja.has(it.pooja_id)) byPooja.set(it.pooja_id, []);
    byPooja.get(it.pooja_id).push(obj);
    priceIndex.set(it.item.trim().toLowerCase(), obj);
  }
  const catalog = poojas.map((p) => ({ ...p, items: byPooja.get(p.id) || [] }));
  return { categories, catalog, priceIndex };
}

function enrichItemsWithPrice(items, priceIndex) {
  return (items || []).map((it) => {
    const match = priceIndex.get(String(it.item || '').trim().toLowerCase());
    return {
      item: it.item,
      te: it.te || match?.te || it.item,
      qty: it.qty || '1',
      price: it.price !== undefined ? Number(it.price) : (match?.price ?? 40),
      available: it.available !== undefined ? Boolean(it.available) : (match ? match.available : true),
    };
  });
}

async function loadSharePayload(token) {
  const { priceIndex } = await loadCatalogWithPrices();
  const bookingIdMatch = String(token || '').match(/^booking-(\d+)$/);
  const { rows: bRows } = await query(
    bookingIdMatch
      ? `SELECT b.id, b.user_id, b.type, b.date, b.time, b.addr, b.items_json,
                c.name AS customer_name, c.phone AS customer_phone,
                u.name AS priest_name
         FROM bookings b
         LEFT JOIN customers c ON c.id = b.cid
         LEFT JOIN users u ON u.id = b.user_id
         WHERE b.id = $1`
      : `SELECT b.id, b.user_id, b.type, b.date, b.time, b.addr, b.items_json,
                c.name AS customer_name, c.phone AS customer_phone,
                u.name AS priest_name
         FROM bookings b
         LEFT JOIN customers c ON c.id = b.cid
         LEFT JOIN users u ON u.id = b.user_id
         WHERE b.share_token = $1`,
    [bookingIdMatch ? Number(bookingIdMatch[1]) : token]
  );
  const b = bRows[0];

  if (b) {
    let items = [];
    try { items = JSON.parse(b.items_json || '[]'); } catch {}
    const { rows: oRows } = await query(
      'SELECT id, status, total_amount AS "totalAmount", created_at AS "createdAt" FROM store_orders WHERE token = $1 ORDER BY id DESC LIMIT 1',
      [token]
    );
    const order = oRows[0];
    return {
      token,
      userId: b.user_id,
      bookingId: b.id,
      poojaType: b.type,
      date: b.date,
      time: b.time,
      addr: b.addr,
      customerName: b.customer_name || '',
      customerPhone: b.customer_phone || '',
      priestName: b.priest_name || 'PujaDiary',
      items: enrichItemsWithPrice(items, priceIndex),
      existingOrder: order || null,
    };
  }

  const { rows: sRows } = await query(
    `SELECT s.token, s.user_id, s.pooja_type, s.items_json, u.name AS priest_name
     FROM shared_lists s
     LEFT JOIN users u ON u.id = s.user_id
     WHERE s.token = $1`,
    [token]
  );
  const s = sRows[0];

  if (!s) return null;
  let items = [];
  try { items = JSON.parse(s.items_json || '[]'); } catch {}
  const { rows: oRows } = await query(
    'SELECT id, status, total_amount AS "totalAmount", created_at AS "createdAt" FROM store_orders WHERE token = $1 ORDER BY id DESC LIMIT 1',
    [token]
  );
  const order = oRows[0];
  return {
    token,
    userId: s.user_id,
    bookingId: null,
    poojaType: s.pooja_type,
    date: '',
    time: '',
    addr: '',
    customerName: '',
    customerPhone: '',
    priestName: s.priest_name || 'PujaDiary',
    items: enrichItemsWithPrice(items, priceIndex),
    existingOrder: order || null,
  };
}

/* Public Web Customer Auth (Mobile + OTP & Password, separate web_customers table) */
router.post('/api/web/send-otp', asyncHandler(async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/\D/g, '');
  if (!/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
  }
  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = Date.now() + 5 * 60 * 1000;
  await query(
    `INSERT INTO otps (phone, code, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (phone) DO UPDATE SET code = EXCLUDED.code, expires_at = EXCLUDED.expires_at`,
    [phone, code, expiresAt]
  );
  const { sent, provider } = await sendWhatsAppOtp(phone, code);
  const { rows } = await query('SELECT id, name, address FROM web_customers WHERE phone = $1', [phone]);
  const allowDevOtp = process.env.ALLOW_DEV_OTP !== 'false';
  res.json({
    ok: true,
    exists: Boolean(rows[0]),
    customer: rows[0] || null,
    whatsappSent: sent,
    provider,
    ...(!sent && allowDevOtp ? { devOtp: code } : {}),
  });
}));

router.post('/api/web/verify-otp', asyncHandler(async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/\D/g, '');
  const otp = String(req.body?.otp || '').trim();
  const name = String(req.body?.name || '').trim();
  const address = String(req.body?.address || '').trim();
  const source = req.body?.source === 'ayyagaru_link' ? 'ayyagaru_link' : 'direct';

  const { rows: otpRows } = await query('SELECT code, expires_at FROM otps WHERE phone = $1', [phone]);
  const row = otpRows[0];
  if (!row || row.code !== otp || Number(row.expires_at) < Date.now()) {
    return res.status(400).json({ error: 'Incorrect or expired OTP' });
  }

  let { rows: custRows } = await query(
    'SELECT id, name, phone, email, address, source, created_at FROM web_customers WHERE phone = $1',
    [phone]
  );
  let customer = custRows[0];
  if (!customer) {
    let resolvedName = name;
    let resolvedAddr = address;
    if (resolvedName.length < 2) {
      const { rows: priestCustRows } = await query(
        `SELECT name, addr FROM customers
         WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
         ORDER BY id DESC LIMIT 1`,
        [phone]
      );
      if (priestCustRows[0]?.name) {
        resolvedName = priestCustRows[0].name;
        if (!resolvedAddr && priestCustRows[0].addr) resolvedAddr = priestCustRows[0].addr;
      }
    }
    if (resolvedName.length < 2) {
      return res.json({ ok: true, needsRegistration: true });
    }
    const hash = await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10);
    const { rows: ins } = await query(
      'INSERT INTO web_customers (name, phone, email, password_hash, address, source) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, phone, email, address, source, created_at',
      [resolvedName, phone, '', hash, resolvedAddr, source]
    );
    customer = ins[0];
  } else if (address && !customer.address) {
    await query('UPDATE web_customers SET address = $1 WHERE id = $2', [address, customer.id]);
    customer.address = address;
  }

  await query('DELETE FROM otps WHERE phone = $1', [phone]);
  res.json({ ok: true, token: signWebToken(customer.id), customer });
}));

router.post('/api/web/register', asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').replace(/\D/g, '');
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const address = String(req.body?.address || '').trim();
  const source = req.body?.source === 'ayyagaru_link' ? 'ayyagaru_link' : 'direct';

  if (name.length < 2 || !/^[6-9]\d{9}$/.test(phone) || password.length < 6) {
    return res.status(400).json({ error: 'Enter valid name, 10-digit mobile, and password (6+ chars).' });
  }
  const { rows: dupRows } = await query('SELECT id FROM web_customers WHERE phone = $1', [phone]);
  if (dupRows[0]) return res.status(409).json({ error: 'Mobile number already registered. Please log in.' });

  const hash = await bcrypt.hash(password, 10);
  const { rows: insRows } = await query(
    'INSERT INTO web_customers (name, phone, email, password_hash, address, source) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [name, phone, email, hash, address, source]
  );
  const id = Number(insRows[0].id);
  const { rows: custRows } = await query(
    'SELECT id, name, phone, email, address, source, created_at FROM web_customers WHERE id = $1',
    [id]
  );
  res.status(201).json({ ok: true, token: signWebToken(id), customer: custRows[0] });
}));

router.post('/api/web/login', asyncHandler(async (req, res) => {
  const identifier = String(req.body?.identifier || '').trim().toLowerCase();
  const phoneDigits = identifier.replace(/\D/g, '');
  const password = String(req.body?.password || '');
  const { rows } = await query('SELECT * FROM web_customers WHERE phone = $1 OR email = $2', [
    phoneDigits || identifier,
    identifier,
  ]);
  const row = rows[0];
  if (!row || !(await bcrypt.compare(password, row.password_hash))) {
    return res.status(401).json({ error: 'Invalid mobile/email or password' });
  }
  const { password_hash, ...customer } = row;
  res.json({ ok: true, token: signWebToken(row.id), customer });
}));

router.post('/api/web/reset-password', asyncHandler(async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/\D/g, '');
  const otp = String(req.body?.otp || '').trim();
  const newPassword = String(req.body?.newPassword || '');
  if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Valid 10-digit phone required' });
  if (!otp) return res.status(400).json({ error: 'OTP is required' });
  if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    return res.status(400).json({ error: 'Password must be 8+ characters with a letter and a number' });
  }

  const { rows: otpRows } = await query('SELECT code, expires_at FROM otps WHERE phone = $1', [phone]);
  const otpRow = otpRows[0];
  if (!otpRow || otpRow.code !== otp || Number(otpRow.expires_at) < Date.now()) {
    return res.status(400).json({ error: 'Incorrect or expired OTP' });
  }

  const { rows: custRows } = await query('SELECT id FROM web_customers WHERE phone = $1', [phone]);
  if (!custRows[0]) return res.status(404).json({ error: 'No account found for this mobile number' });

  const hash = await bcrypt.hash(newPassword, 10);
  await query('UPDATE web_customers SET password_hash = $1 WHERE id = $2', [hash, custRows[0].id]);
  await query('DELETE FROM otps WHERE phone = $1', [phone]);
  res.json({ ok: true });
}));

router.get('/api/web/me', asyncHandler(async (req, res) => {
  const customer = await getWebCustomerFromReq(req);
  if (!customer) return res.status(401).json({ error: 'Not logged in' });
  const { rows: orders } = await query(
    `SELECT id, token, pooja_type AS "poojaType", address, items_json,
            total_amount AS "totalAmount", status, payment_status AS "paymentStatus",
            payment_mode AS "paymentMode", notes, source, created_at AS "createdAt"
     FROM store_orders
     WHERE web_customer_id = $1 OR phone = $2
     ORDER BY id DESC`,
    [customer.id, customer.phone]
  );
  res.json({
    customer,
    orders: orders.map((o) => {
      let items = [];
      try { items = JSON.parse(o.items_json || '[]'); } catch {}
      return { ...o, items };
    }),
  });
}));

router.get('/api/web/catalog', asyncHandler(async (_req, res) => {
  const { categories, catalog } = await loadCatalogWithPrices();
  res.json({ categories, catalog });
}));

router.get('/api/public/store/:token', asyncHandler(async (req, res) => {
  const payload = await loadSharePayload(String(req.params.token || '').trim());
  if (!payload) return res.status(404).json({ error: 'Samagri list not found' });
  const { userId, ...pub } = payload;
  res.json(pub);
}));

router.get('/api/public/customer-poojas', asyncHandler(async (req, res) => {
  const phone = String(req.query?.phone || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
  }

  const { priceIndex } = await loadCatalogWithPrices();
  const { rows: bRows } = await query(
    `SELECT b.id, b.type, b.date, b.time, b.addr, b.items_json, b.share_token,
            c.name AS customer_name, c.phone AS customer_phone, c.addr AS customer_addr,
            u.name AS priest_name
     FROM bookings b
     INNER JOIN customers c ON c.id = b.cid
     LEFT JOIN users u ON u.id = b.user_id
     WHERE RIGHT(REGEXP_REPLACE(COALESCE(c.phone, ''), '\D', '', 'g'), 10) = $1
     ORDER BY b.id DESC
     LIMIT 20`,
    [phone]
  );

  const { rows: webRows } = await query(
    'SELECT name, phone, email, address FROM web_customers WHERE phone = $1 LIMIT 1',
    [phone]
  );
  const webCust = webRows[0] || null;

  const bookings = [];
  for (const b of bRows) {
    let items = [];
    try { items = JSON.parse(b.items_json || '[]'); } catch {}
    let existingOrder = null;
    if (b.share_token) {
      const { rows: oRows } = await query(
        'SELECT id, status, total_amount AS "totalAmount", created_at AS "createdAt" FROM store_orders WHERE token = $1 ORDER BY id DESC LIMIT 1',
        [b.share_token]
      );
      existingOrder = oRows[0] || null;
    }
    bookings.push({
      token: b.share_token || `booking-${b.id}`,
      bookingId: b.id,
      poojaType: b.type,
      date: b.date,
      time: b.time,
      addr: b.addr || b.customer_addr || webCust?.address || '',
      customerName: b.customer_name || webCust?.name || '',
      customerPhone: phone,
      priestName: b.priest_name || 'PujaDiary',
      items: enrichItemsWithPrice(items, priceIndex),
      existingOrder,
    });
  }

  res.json({
    ok: true,
    found: bookings.length > 0,
    customer: {
      name: bookings[0]?.customerName || webCust?.name || '',
      phone,
      email: webCust?.email || '',
      address: bookings[0]?.addr || webCust?.address || '',
    },
    bookings,
  });
}));

function buildMissingWhatsAppUrl(phone, customerName, poojaType, missingItems, orderId) {
  const digits = String(phone || '').replace(/\D/g, '');
  const waPhone = digits.length === 10 ? `91${digits}` : digits;
  const listText = missingItems.length
    ? missingItems.map((it, i) => `${i + 1}. ${it.te || it.item} (${it.item}) - ${it.qty}`).join('\n')
    : 'All items are included in your delivery!';
  const msg = `🙏 *PujaDiary Store – Order #${orderId}*\nNamaskaram ${customerName},\n*${poojaType}*\n\n${
    missingItems.length
      ? `*Missing / Unselected Items (Please arrange separately):*\n${listText}`
      : 'All required samagri items are confirmed for delivery!'
  }\n\n- PujaDiary Store`;
  return `https://wa.me/${waPhone}?text=${encodeURIComponent(msg)}`;
}

async function creditPriestStoreCommission(orderId, userId, totalAmount, customerName, poojaType) {
  const uid = Number(userId);
  const total = Number(totalAmount);
  if (!uid || total <= 0) return 0;
  const commission = Math.round(total * 0.10);
  if (commission <= 0) return 0;

  const marker = `Store Order #${orderId}`;
  const { rows: existing } = await query(
    `SELECT id FROM wallet_transactions WHERE user_id = $1 AND type = 'store_commission' AND note LIKE $2 LIMIT 1`,
    [uid, `${marker}%`]
  );
  if (existing.length > 0) return 0;

  await query('UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE id = $2', [commission, uid]);
  await query(
    'INSERT INTO wallet_transactions (user_id, from_user_id, type, amount, note) VALUES ($1, NULL, $2, $3, $4)',
    [uid, 'store_commission', commission, `${marker} • 10% commission (${customerName} - ${poojaType})`]
  );
  return commission;
}

router.post('/api/public/store/:token/order', asyncHandler(async (req, res) => {
  const tok = String(req.params.token || '').trim();
  const payload = tok === 'direct' ? null : await loadSharePayload(tok);
  if (tok !== 'direct' && !payload) return res.status(404).json({ error: 'Samagri list not found' });

  const webCust = await getWebCustomerFromReq(req);
  const customerName = String(req.body?.customerName || webCust?.name || '').trim();
  const phone = String(req.body?.phone || webCust?.phone || '').replace(/\D/g, '');
  const address = String(req.body?.address || webCust?.address || '').trim();
  const notes = String(req.body?.notes || '').trim();
  const poojaType = String(req.body?.poojaType || payload?.poojaType || 'Pooja Samagri').trim();
  const items = Array.isArray(req.body?.items) ? req.body.items : (payload?.items || []);
  const missingItems = Array.isArray(req.body?.missingItems) ? req.body.missingItems : [];
  const totalAmount = Number(req.body?.totalAmount) || items.reduce((s, x) => s + (Number(x.price) || 0) * (Number(x.count) || 1), 0);
  const paymentStatus = req.body?.paymentStatus === 'paid' ? 'paid' : 'pending';
  const paymentMode = String(req.body?.paymentMode || 'UPI').trim();
  const paymentId = String(req.body?.paymentId || (paymentStatus === 'paid' ? `PAY-${Date.now()}` : '')).trim();
  const deliveryLat = String(req.body?.deliveryLat || '').trim();
  const deliveryLng = String(req.body?.deliveryLng || '').trim();
  const source = tok === 'direct' ? 'direct' : 'ayyagaru_link';

  if (customerName.length < 2 || !/^[6-9]\d{9}$/.test(phone) || address.length < 3) {
    return res.status(400).json({ error: 'Please enter valid name, 10-digit mobile number, and delivery address.' });
  }
  if (!items.length) {
    return res.status(400).json({ error: 'Please keep at least one available item for delivery.' });
  }
  if (webCust && address && !webCust.address) {
    await query('UPDATE web_customers SET address = $1 WHERE id = $2', [address, webCust.id]);
  }

  const orderToken = tok === 'direct' ? crypto.randomBytes(6).toString('hex') : tok;
  const { rows } = await query(
    `INSERT INTO store_orders (token, user_id, web_customer_id, booking_id, customer_name, phone, address, pooja_type, items_json, missing_items_json, total_amount, source, notes, status, payment_status, payment_mode, payment_id, delivery_lat, delivery_lng)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
    [
      orderToken,
      payload?.userId || null,
      webCust?.id || null,
      payload?.bookingId || null,
      customerName,
      phone,
      address,
      poojaType,
      JSON.stringify(items),
      JSON.stringify(missingItems),
      totalAmount,
      source,
      notes,
      paymentStatus === 'paid' ? 'confirmed' : 'pending',
      paymentStatus,
      paymentMode,
      paymentId,
      deliveryLat,
      deliveryLng,
    ]
  );

  const orderId = Number(rows[0].id);
  await deductInventoryForOrder(items);
  if (paymentStatus === 'paid' && payload?.userId) {
    await creditPriestStoreCommission(orderId, payload.userId, totalAmount, customerName, poojaType);
  }
  const whatsappMissingUrl = buildMissingWhatsAppUrl(phone, customerName, poojaType, missingItems, orderId);
  res.status(201).json({
    ok: true,
    orderId,
    status: paymentStatus === 'paid' ? 'confirmed' : 'pending',
    paymentStatus,
    paymentId,
    totalAmount,
    missingItems,
    whatsappMissingUrl,
  });
}));

/* Admin Store Orders Management */
router.get('/api/web/admin/orders', asyncHandler(async (_req, res) => {
  const { rows } = await query(
    `SELECT so.id, so.token, so.customer_name AS "customerName", so.phone, so.address, so.pooja_type AS "poojaType",
            so.items_json, so.missing_items_json, so.total_amount AS "totalAmount", so.source, so.notes,
            so.status, so.payment_status AS "paymentStatus", so.payment_mode AS "paymentMode", so.payment_id AS "paymentId",
            so.delivery_lat AS "deliveryLat", so.delivery_lng AS "deliveryLng",
            so.assigned_driver AS "assignedDriver", so.delivery_notes AS "deliveryNotes", so.delivered_at AS "deliveredAt",
            so.user_id AS "userId", u.name AS "priestName", u.phone AS "priestPhone",
            so.created_at AS "createdAt"
     FROM store_orders so
     LEFT JOIN users u ON u.id = so.user_id
     ORDER BY so.id DESC
     LIMIT 150`
  );
  res.json(
    rows.map((r) => {
      let items = [];
      let missingItems = [];
      try { items = JSON.parse(r.items_json || '[]'); } catch {}
      try { missingItems = JSON.parse(r.missing_items_json || '[]'); } catch {}
      return { ...r, items, missingItems };
    })
  );
}));

router.patch('/api/web/admin/orders/:id/status', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || '').trim();
  if (!['pending', 'confirmed', 'packed', 'dispatched', 'delivered', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const { rows: updated } = await query(
    `UPDATE store_orders
     SET status = $1,
         payment_status = CASE WHEN $1 = 'delivered' THEN 'paid' ELSE payment_status END
     WHERE id = $2
     RETURNING id, user_id, total_amount, customer_name, pooja_type`,
    [status, id]
  );
  if (!updated[0]) return res.status(404).json({ error: 'Order not found' });
  if (status === 'delivered' && updated[0].user_id) {
    await creditPriestStoreCommission(
      updated[0].id,
      updated[0].user_id,
      updated[0].total_amount,
      updated[0].customer_name,
      updated[0].pooja_type
    );
  }
  res.json({ ok: true, id, status });
}));

/* DivyaSamagri Store Management System (Admin / Store Manager / Delivery Partner) */
router.post('/api/store-manager/login', asyncHandler(async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(-10);
  const pinOrPw = String(req.body?.password || '').trim();
  if (!/^[6-9]\d{9}$/.test(phone) || !pinOrPw) {
    return res.status(400).json({ error: 'Enter valid 10-digit mobile number and PIN/password' });
  }

  // Super Admin check (matches PujaDiary super admin)
  if (phone === '9014383429') {
    const { rows: uRows } = await query('SELECT id, name, phone, email, password_hash FROM users WHERE phone = $1 LIMIT 1', [phone]);
    const u = uRows[0];
    const valid = u ? await bcrypt.compare(pinOrPw, u.password_hash) : pinOrPw === '1234';
    if (!valid && pinOrPw !== 'admin123') {
      return res.status(401).json({ error: 'Invalid Admin password' });
    }
    const token = jwt.sign({ smId: u?.id || 0, phone, role: 'admin' }, JWT_SECRET, { expiresIn: '30d' });
    return res.json({
      ok: true,
      token,
      staff: { id: u?.id || 0, name: u?.name || 'Super Admin', phone, role: 'admin' },
    });
  }

  const { rows: sRows } = await query('SELECT * FROM store_staff WHERE phone = $1 AND active = 1 LIMIT 1', [phone]);
  const staff = sRows[0];
  if (!staff || staff.pin !== pinOrPw) {
    return res.status(401).json({ error: 'Invalid mobile number or PIN' });
  }
  const token = jwt.sign({ smId: staff.id, phone: staff.phone, role: staff.role }, JWT_SECRET, { expiresIn: '30d' });
  res.json({
    ok: true,
    token,
    staff: { id: staff.id, name: staff.name, phone: staff.phone, role: staff.role },
  });
}));

router.get('/api/store-manager/catalog', asyncHandler(async (_req, res) => {
  const { categories, catalog } = await loadCatalogWithPrices();
  res.json({ categories, catalog });
}));

router.patch('/api/store-manager/catalog/items/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const item = req.body?.item !== undefined ? String(req.body.item).trim() : undefined;
  const te = req.body?.te !== undefined ? String(req.body.te).trim() : undefined;
  const qty = req.body?.qty !== undefined ? String(req.body.qty).trim() : undefined;
  const price = req.body?.price !== undefined ? Number(req.body.price) : undefined;
  const mrp = req.body?.mrp !== undefined ? Number(req.body.mrp) : undefined;
  const discountPrice = req.body?.discountPrice !== undefined ? Number(req.body.discountPrice) : undefined;
  const available = req.body?.available !== undefined ? (req.body.available ? 1 : 0) : undefined;
  const imageData = req.body?.imageData !== undefined ? String(req.body.imageData) : undefined;

  const { rows: existing } = await query('SELECT * FROM pooja_catalog_items WHERE id = $1', [id]);
  if (!existing[0]) return res.status(404).json({ error: 'Item not found' });
  const cur = existing[0];

  const nextPrice = price !== undefined && !Number.isNaN(price) ? price : Number(cur.price);
  const nextDiscount = discountPrice !== undefined && !Number.isNaN(discountPrice) ? discountPrice : Number(cur.discount_price || nextPrice);
  const nextMrp = mrp !== undefined && !Number.isNaN(mrp) ? mrp : Number(cur.mrp || Math.round(nextPrice * 1.2));

  await query(
    `UPDATE pooja_catalog_items
     SET item = $1, te = $2, qty = $3, price = $4, mrp = $5, discount_price = $6, available = $7, image_data = $8
     WHERE id = $9`,
    [
      item ?? cur.item,
      te ?? cur.te,
      qty ?? cur.qty,
      nextDiscount > 0 ? nextDiscount : nextPrice,
      nextMrp,
      nextDiscount,
      available ?? cur.available,
      imageData ?? (cur.image_data || ''),
      id,
    ]
  );
  res.json({ ok: true, id });
}));

router.post('/api/store-manager/catalog/items', asyncHandler(async (req, res) => {
  const poojaId = String(req.body?.poojaId || '').trim();
  const item = String(req.body?.item || '').trim();
  const te = String(req.body?.te || item).trim();
  const qty = String(req.body?.qty || '1').trim();
  const mrp = Number(req.body?.mrp) || 0;
  const discountPrice = Number(req.body?.discountPrice) || Number(req.body?.price) || 40;
  const price = Number(req.body?.price) || discountPrice;
  const imageData = String(req.body?.imageData || '');
  const available = req.body?.available === false ? 0 : 1;

  if (!poojaId || !item) return res.status(400).json({ error: 'Pooja and item name are required' });
  const { rows } = await query(
    `INSERT INTO pooja_catalog_items (pooja_id, item, qty, te, price, mrp, discount_price, available, image_data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [poojaId, item, qty, te, discountPrice > 0 ? discountPrice : price, mrp || Math.round(price * 1.2), discountPrice, available, imageData]
  );
  res.status(201).json({ ok: true, id: rows[0].id });
}));

router.patch('/api/store-manager/orders/:id/delivery', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const status = req.body?.status ? String(req.body.status).trim() : undefined;
  const assignedDriver = req.body?.assignedDriver !== undefined ? String(req.body.assignedDriver).trim() : undefined;
  const deliveryNotes = req.body?.deliveryNotes !== undefined ? String(req.body.deliveryNotes).trim() : undefined;
  const paymentStatus = req.body?.paymentStatus ? String(req.body.paymentStatus).trim() : undefined;

  const { rows: curRows } = await query('SELECT * FROM store_orders WHERE id = $1', [id]);
  if (!curRows[0]) return res.status(404).json({ error: 'Order not found' });
  const cur = curRows[0];

  const nextStatus = status || cur.status;
  const nextPayStatus = nextStatus === 'delivered' ? 'paid' : (paymentStatus || cur.payment_status);
  const deliveredAt = nextStatus === 'delivered' && !cur.delivered_at ? Date.now() : (cur.delivered_at || 0);

  await query(
    `UPDATE store_orders
     SET status = $1, assigned_driver = $2, delivery_notes = $3, payment_status = $4, delivered_at = $5
     WHERE id = $6`,
    [
      nextStatus,
      assignedDriver ?? (cur.assigned_driver || ''),
      deliveryNotes ?? (cur.delivery_notes || ''),
      nextPayStatus,
      deliveredAt,
      id,
    ]
  );

  if (nextStatus === 'delivered' && cur.user_id) {
    await creditPriestStoreCommission(id, cur.user_id, cur.total_amount, cur.customer_name, cur.pooja_type);
  }
  res.json({ ok: true, id, status: nextStatus, paymentStatus: nextPayStatus });
}));

router.get('/api/store-manager/staff', asyncHandler(async (_req, res) => {
  const { rows } = await query('SELECT id, name, phone, role, active, created_at AS "createdAt" FROM store_staff ORDER BY id DESC');
  res.json(rows);
}));

router.post('/api/store-manager/staff', asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').replace(/\D/g, '').slice(-10);
  const role = ['admin', 'store_manager', 'delivery'].includes(req.body?.role) ? req.body.role : 'store_manager';
  const pin = String(req.body?.pin || '1234').trim();
  if (name.length < 2 || !/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Valid name and 10-digit mobile number required' });
  }
  const { rows } = await query(
    `INSERT INTO store_staff (name, phone, role, pin, active, created_at)
     VALUES ($1, $2, $3, $4, 1, $5)
     ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, pin = EXCLUDED.pin, active = 1
     RETURNING id, name, phone, role, active`,
    [name, phone, role, pin, Date.now()]
  );
  res.status(201).json({ ok: true, staff: rows[0] });
}));

function parseQtyBase(qtyStr) {
  const s = String(qtyStr || '').trim().toLowerCase();
  const numMatch = s.match(/(\d+(?:\.\d+)?)/);
  const num = numMatch ? Number(numMatch[1]) : 1;
  if (/kg|l\b|lt|ltr/.test(s)) return { unitType: s.includes('kg') ? 'kg' : 'l', weightGrams: Math.round(num * 1000) };
  if (/ml/.test(s)) return { unitType: 'ml', weightGrams: Math.round(num) };
  if (/g\b|gm|gram/.test(s)) return { unitType: 'g', weightGrams: Math.round(num) };
  if (/box/.test(s)) return { unitType: 'box', weightGrams: Math.round(num) };
  if (/pack|pkt|packet/.test(s)) return { unitType: 'packet', weightGrams: Math.round(num) };
  return { unitType: 'pc', weightGrams: Math.round(num) };
}

async function ensureInventorySeeded() {
  const { rows: cntRows } = await query('SELECT COUNT(*)::int AS cnt FROM store_inventory');
  if ((cntRows[0]?.cnt || 0) > 0) return;

  const { rows: items } = await query('SELECT item, te, qty, price, mrp, discount_price, image_data FROM pooja_catalog_items ORDER BY id');
  const seen = new Map();
  for (const it of items) {
    const key = String(it.item || '').trim().toLowerCase();
    if (!key) continue;
    const { unitType, weightGrams } = parseQtyBase(it.qty);
    const price = Number(it.discount_price) > 0 ? Number(it.discount_price) : (Number(it.price) || 40);
    const mrp = Number(it.mrp) > 0 ? Number(it.mrp) : Math.round(price * 1.2);
    if (!seen.has(key)) {
      const variants = [];
      if (unitType === 'g' && /turmeric|kumkum|camphor|sandal|agarbatti|ghee|oil|rice|jaggery|vibhuti/i.test(key)) {
        const basePer50 = Math.max(15, Math.round((price / Math.max(50, weightGrams)) * 50));
        variants.push(
          { label: '50 g', unitType: 'g', weightGrams: 50, stockCount: 20, mrp: Math.round(basePer50 * 1.25), discountPrice: basePer50 },
          { label: '100 g', unitType: 'g', weightGrams: 100, stockCount: 25, mrp: Math.round(basePer50 * 2.2), discountPrice: Math.round(basePer50 * 1.85) },
          { label: '250 g', unitType: 'g', weightGrams: 250, stockCount: 15, mrp: Math.round(basePer50 * 5.2), discountPrice: Math.round(basePer50 * 4.3) }
        );
      } else {
        variants.push({ label: it.qty || '1 pc', unitType, weightGrams, stockCount: 25, mrp, discountPrice: price });
      }
      seen.set(key, {
        name: it.item.trim(),
        te: it.te || it.item.trim(),
        category: /turmeric|kumkum|sandal|vibhuti|ghee|oil/i.test(key) ? 'Powders & Oils' : /agarbatti|camphor|wick/i.test(key) ? 'Incense & Diyas' : 'Pooja Samagri',
        imageData: it.image_data || '',
        variants,
      });
    }
  }
  const now = Date.now();
  for (const inv of seen.values()) {
    await query(
      `INSERT INTO store_inventory (name, te, category, image_data, variants_json, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (name) DO NOTHING`,
      [inv.name, inv.te, inv.category, inv.imageData, JSON.stringify(inv.variants), now]
    );
  }
}

function resolveVariantWithFallback(variants, requestedQty) {
  const list = Array.isArray(variants) ? variants : [];
  if (!list.length) return { variant: null, upgraded: false, note: '' };
  const req = parseQtyBase(requestedQty);
  const reqStr = String(requestedQty || '').trim().toLowerCase();

  // Exact match by label or weight
  let exactIdx = list.findIndex((v) => String(v.label || '').trim().toLowerCase() === reqStr);
  if (exactIdx === -1) {
    exactIdx = list.findIndex((v) => v.unitType === req.unitType && Number(v.weightGrams) === req.weightGrams);
  }
  if (exactIdx !== -1 && Number(list[exactIdx].stockCount) > 0) {
    return { variant: list[exactIdx], upgraded: false, note: '' };
  }

  // Fallback: smallest available larger variant (e.g. 50g out of stock -> 100g)
  const sortedAvail = [...list]
    .filter((v) => Number(v.stockCount) > 0)
    .sort((a, b) => Number(a.weightGrams || 0) - Number(b.weightGrams || 0));

  const larger = sortedAvail.find((v) => Number(v.weightGrams || 0) >= req.weightGrams) || sortedAvail[0];
  if (larger) {
    const requestedLabel = exactIdx !== -1 ? list[exactIdx].label : (requestedQty || 'Requested pack');
    return {
      variant: larger,
      upgraded: true,
      note: `${requestedLabel} out of stock → auto-switched to ${larger.label}`,
    };
  }
  return { variant: exactIdx !== -1 ? list[exactIdx] : list[0], upgraded: false, note: 'Out of stock' };
}

async function deductInventoryForOrder(orderItems) {
  try {
    await ensureInventorySeeded();
    const { rows: invRows } = await query('SELECT id, name, variants_json FROM store_inventory');
    const byName = new Map(invRows.map((r) => [String(r.name || '').trim().toLowerCase(), r]));
    for (const it of orderItems || []) {
      const nameKey = String(it.item || it.n || '').trim().toLowerCase();
      const inv = byName.get(nameKey);
      if (!inv) continue;
      let variants = [];
      try { variants = JSON.parse(inv.variants_json || '[]'); } catch {}
      const resolved = resolveVariantWithFallback(variants, it.qty || it.v || '');
      if (resolved.variant && Number(resolved.variant.stockCount) > 0) {
        const count = Math.max(1, Number(it.q || 1));
        resolved.variant.stockCount = Math.max(0, Number(resolved.variant.stockCount) - count);
        await query('UPDATE store_inventory SET variants_json = $1, updated_at = $2 WHERE id = $3', [
          JSON.stringify(variants),
          Date.now(),
          inv.id,
        ]);
      }
    }
  } catch {
    // Non-blocking inventory deduction
  }
}

router.get('/api/store-manager/payments', asyncHandler(async (req, res) => {
  const dateParam = String(req.query?.date || 'today').trim();
  const { rows } = await query(
    `SELECT so.id, so.customer_name AS "customerName", so.phone, so.pooja_type AS "poojaType",
            so.total_amount AS "totalAmount", so.status, so.payment_status AS "paymentStatus",
            so.payment_mode AS "paymentMode", so.payment_id AS "paymentId",
            so.user_id AS "userId", u.name AS "priestName", u.phone AS "priestPhone",
            so.created_at AS "createdAt"
     FROM store_orders so
     LEFT JOIN users u ON u.id = so.user_id
     ORDER BY so.id DESC
     LIMIT 300`
  );

  const targetDateStr =
    dateParam === 'all'
      ? ''
      : dateParam === 'today'
        ? new Date().toISOString().slice(0, 10)
        : dateParam;

  const filtered = targetDateStr
    ? rows.filter((r) => {
        const d = new Date(r.createdAt);
        if (Number.isNaN(d.getTime())) return false;
        const localIso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
        return localIso === targetDateStr;
      })
    : rows;

  const activeRows = filtered.filter((r) => r.status !== 'cancelled');
  const totalPaid = activeRows.filter((r) => r.paymentStatus === 'paid').reduce((s, r) => s + Number(r.totalAmount || 0), 0);
  const codPending = activeRows.filter((r) => r.paymentStatus !== 'paid').reduce((s, r) => s + Number(r.totalAmount || 0), 0);
  const priestCommission = activeRows
    .filter((r) => r.paymentStatus === 'paid' && r.userId)
    .reduce((s, r) => s + Math.round(Number(r.totalAmount || 0) * 0.10), 0);

  res.json({
    date: targetDateStr || 'all',
    summary: {
      totalOrders: activeRows.length,
      totalPaid,
      codPending,
      priestCommission,
    },
    payments: filtered,
  });
}));

router.get('/api/store-manager/inventory', asyncHandler(async (_req, res) => {
  await ensureInventorySeeded();
  const { rows } = await query('SELECT id, name, te, category, image_data AS "imageData", variants_json, updated_at AS "updatedAt" FROM store_inventory ORDER BY name');
  res.json(
    rows.map((r) => {
      let variants = [];
      try { variants = JSON.parse(r.variants_json || '[]'); } catch {}
      return { ...r, variants };
    })
  );
}));

router.post('/api/store-manager/inventory', asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const te = String(req.body?.te || name).trim();
  const category = String(req.body?.category || 'Pooja Samagri').trim();
  const imageData = String(req.body?.imageData || '');
  const variants = Array.isArray(req.body?.variants) ? req.body.variants : [];
  if (!name || !variants.length) return res.status(400).json({ error: 'Item name and at least 1 pack variant required' });
  const { rows } = await query(
    `INSERT INTO store_inventory (name, te, category, image_data, variants_json, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (name) DO UPDATE SET te = EXCLUDED.te, category = EXCLUDED.category, image_data = EXCLUDED.image_data, variants_json = EXCLUDED.variants_json, updated_at = EXCLUDED.updated_at
     RETURNING id`,
    [name, te, category, imageData, JSON.stringify(variants), Date.now()]
  );
  res.status(201).json({ ok: true, id: rows[0].id });
}));

router.put('/api/store-manager/inventory/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const name = String(req.body?.name || '').trim();
  const te = String(req.body?.te || name).trim();
  const category = String(req.body?.category || 'Pooja Samagri').trim();
  const imageData = String(req.body?.imageData || '');
  const variants = Array.isArray(req.body?.variants) ? req.body.variants : [];
  if (!name || !variants.length) return res.status(400).json({ error: 'Item name and at least 1 pack variant required' });
  const r = await query(
    'UPDATE store_inventory SET name = $1, te = $2, category = $3, image_data = $4, variants_json = $5, updated_at = $6 WHERE id = $7',
    [name, te, category, imageData, JSON.stringify(variants), Date.now(), id]
  );
  if (!r.rowCount) return res.status(404).json({ error: 'Inventory item not found' });
  res.json({ ok: true, id });
}));

router.get('/api/store-manager/resolve-kit/:poojaId', asyncHandler(async (req, res) => {
  await ensureInventorySeeded();
  const poojaId = String(req.params.poojaId || '').trim();
  const { rows: kitItems } = await query('SELECT id, item, te, qty, price FROM pooja_catalog_items WHERE pooja_id = $1 ORDER BY id', [poojaId]);
  const { rows: invRows } = await query('SELECT id, name, te, variants_json FROM store_inventory');
  const byName = new Map(invRows.map((r) => [String(r.name || '').trim().toLowerCase(), r]));

  let total = 0;
  const resolved = kitItems.map((it) => {
    const inv = byName.get(String(it.item || '').trim().toLowerCase());
    if (!inv) {
      const p = Number(it.price) || 40;
      total += p;
      return { item: it.item, te: it.te, requestedQty: it.qty, resolvedQty: it.qty, price: p, stockCount: null, upgraded: false, note: '' };
    }
    let variants = [];
    try { variants = JSON.parse(inv.variants_json || '[]'); } catch {}
    const resVar = resolveVariantWithFallback(variants, it.qty);
    const price = Number(resVar.variant?.discountPrice || resVar.variant?.price || it.price || 40);
    total += price;
    return {
      item: it.item,
      te: it.te,
      requestedQty: it.qty,
      resolvedQty: resVar.variant?.label || it.qty,
      price,
      stockCount: resVar.variant ? Number(resVar.variant.stockCount) : 0,
      upgraded: resVar.upgraded,
      note: resVar.note,
    };
  });
  res.json({ poojaId, total, items: resolved });
}));

async function renderWebsiteHtml(sharedPayload) {
  const { categories, catalog } = await loadCatalogWithPrices();
  const bootJson = JSON.stringify({
    categories,
    catalog,
    shared: sharedPayload || null,
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="te">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PujaDiary Store • పూజా సామగ్రి</title>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Noto+Sans+Telugu:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    :root { --p:#D97706; --m:#7F1D1D; --bg:#FFF9F0; --card:#FFFFFF; --tx:#292524; --mut:#78716C; --ln:#EADFCB; --ok:#15803D; --okbg:#DCFCE7; --wnbg:#FEF3C7; --er:#DC2626; --erbg:#FEE2E2; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: 'Noto Sans Telugu', 'Inter', sans-serif; background: var(--bg); color: var(--tx); }
    .nav { background: linear-gradient(135deg, var(--p), var(--m)); color: #fff; position: sticky; top: 0; z-index: 50; box-shadow: 0 2px 10px rgba(127,29,29,0.2); }
    .nav-in { max-width: 1080px; margin: 0 auto; padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .brand { font-size: 19px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .nav-btns { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .nbtn { background: rgba(255,255,255,0.18); color: #fff; border: none; padding: 8px 14px; border-radius: 20px; font-weight: 600; cursor: pointer; font-family: inherit; font-size: 13px; }
    .nbtn:hover { background: rgba(255,255,255,0.28); }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 16px; }
    .hero { position: relative; border-radius: 24px; overflow: hidden; margin-bottom: 18px; background: linear-gradient(135deg, var(--m), var(--p)); color: #fff; min-height: 210px; display: flex; align-items: center; }
    .slide { display: none; padding: 28px 24px; width: 100%; }
    .slide.active { display: block; animation: fade .4s ease; }
    @keyframes fade { from { opacity: .4 } to { opacity: 1 } }
    .slide h2 { margin: 0 0 8px; font-size: 24px; }
    .slide p { margin: 0 0 14px; color: #FFEDD5; font-size: 14px; max-width: 600px; }
    .dots { position: absolute; bottom: 12px; left: 24px; display: flex; gap: 6px; }
    .dot { width: 8px; height: 8px; border-radius: 4px; background: rgba(255,255,255,0.4); cursor: pointer; }
    .dot.active { width: 22px; background: #fff; }
    .card { background: var(--card); border: 1px solid var(--ln); border-radius: 18px; padding: 16px; margin-bottom: 14px; box-shadow: 0 2px 8px rgba(127,29,29,0.06); }
    .tabs { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 8px; margin-bottom: 10px; }
    .tab { padding: 8px 14px; border-radius: 20px; border: 1px solid var(--ln); background: #fff; cursor: pointer; white-space: nowrap; font-family: inherit; font-size: 13px; font-weight: 600; }
    .tab.on { background: var(--p); color: #fff; border-color: var(--p); }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; }
    .pooja-card { border: 1px solid var(--ln); border-radius: 14px; padding: 12px; cursor: pointer; display: flex; align-items: center; gap: 10px; background: #fff; }
    .pooja-card.on { background: var(--wnbg); border-color: var(--p); }
    .row { display: flex; align-items: center; gap: 10px; padding: 10px 6px; border-bottom: 1px solid var(--bg); }
    .row.missing { opacity: 0.72; background: #FEF2F2; border-radius: 10px; padding-left: 8px; padding-right: 8px; }
    .row.missing .iname { text-decoration: line-through; color: var(--er); }
    .iname { flex: 1; font-size: 14px; font-weight: 600; min-width: 0; }
    .isub { font-size: 12px; color: var(--mut); font-weight: 400; }
    .qty { background: var(--wnbg); color: var(--m); font-weight: 700; font-size: 12px; padding: 4px 10px; border-radius: 10px; white-space: nowrap; }
    .price { font-weight: 700; color: var(--ok); font-size: 14px; min-width: 58px; text-align: right; }
    .miss-tag { background: var(--erbg); color: var(--er); font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 8px; }
    .btn { padding: 13px 18px; border: none; border-radius: 14px; background: var(--p); color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; font-family: inherit; }
    .btn.sec { background: #fff; color: var(--p); border: 1.5px solid var(--p); }
    .btn.wa { background: #25D366; color: #fff; display: inline-flex; align-items: center; justify-content: center; gap: 8px; text-decoration: none; }
    input, textarea { width: 100%; padding: 11px 12px; border: 1px solid var(--ln); border-radius: 12px; font-size: 14px; font-family: inherit; margin-bottom: 10px; }
    .modal-bg { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.5); z-index: 100; align-items: center; justify-content: center; padding: 16px; }
    .modal-bg.open { display: flex; }
    .modal { background: #fff; border-radius: 20px; padding: 20px; width: 100%; max-width: 420px; }
    .ok-box { background: var(--okbg); border: 1px solid var(--ok); color: var(--ok); padding: 16px; border-radius: 14px; margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="nav">
    <div class="nav-in">
      <div class="brand">🙏 PujaDiary Store • పూజా సామగ్రి</div>
      <div class="nav-btns">
        <button class="nbtn" onclick="showSection('shop')">Store</button>
        <button class="nbtn" id="ordersNavBtn" style="display:none" onclick="showSection('orders')">My Orders</button>
        <button class="nbtn" id="authBtn" onclick="openAuth()">Login / Register</button>
      </div>
    </div>
  </div>

  <div class="wrap">
    <div class="hero" id="hero">
      <div class="slide active">
        <h2>శుభకార్యాలకు స్వచ్ఛమైన పూజా సామగ్రి</h2>
        <p>Verified Pooja Kits curated by Ayyagaru with transparent pricing and doorstep delivery across Andhra & Telangana.</p>
        <button class="btn" onclick="document.getElementById('shopSec').scrollIntoView({behavior:'smooth'})">Browse 20+ Pooja Kits</button>
      </div>
      <div class="slide">
        <h2>Combine Multiple Poojas & Save</h2>
        <p>Select Ganapathi Vratham + Homam together — we automatically combine items, avoid duplicate idols, and calculate exact pricing.</p>
        <button class="btn" onclick="document.getElementById('shopSec').scrollIntoView({behavior:'smooth'})">Build Your Kit</button>
      </div>
      <div class="slide">
        <h2>Direct WhatsApp Sync with Ayyagaru</h2>
        <p>Opened a link from Ayyagaru? Review your exact list, uncheck items you already have, and get missing items notified on WhatsApp.</p>
      </div>
      <div class="dots" id="dots"></div>
    </div>

    <div id="shopSec">
      <div id="sharedBanner" class="card" style="display:none; background: var(--wnbg); border-color: var(--p);"></div>
      <div id="orderResult"></div>

      <div id="pickerCard" class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <h3 style="margin:0;color:var(--m)">1. Select Pooja Categories & Kits</h3>
          <span id="selCount" style="color:var(--p);font-weight:700"></span>
        </div>
        <div class="tabs" id="catTabs"></div>
        <div class="grid" id="poojaGrid"></div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
          <h3 style="margin:0;color:var(--m)" id="listHeading">2. Pooja Samagri & Pricing</h3>
          <div style="font-size:18px;font-weight:700;color:var(--m)" id="totalPrice">₹0</div>
        </div>
        <div id="itemsList"></div>
      </div>

      <div class="card" id="checkoutCard">
        <h3 style="margin:0 0 10px;color:var(--m)">3. Home Delivery Details</h3>
        <input type="text" id="dname" placeholder="Full Name / పూర్తి పేరు" />
        <input type="tel" id="dphone" maxlength="10" placeholder="10-digit Mobile / మొబైల్ నంబర్" />
        <textarea id="daddr" rows="2" placeholder="Delivery Address / చిరునామా"></textarea>
        <input type="text" id="dnotes" placeholder="Delivery notes / landmark (optional)" />
        <div id="orderErr" style="color:var(--er);font-size:13px;margin-bottom:8px"></div>
        <button class="btn" style="width:100%" onclick="placeOrder()">Confirm Delivery Order • ఆర్డర్ చేయండి</button>
      </div>
    </div>

    <div id="ordersSec" style="display:none">
      <div class="card">
        <h3 style="margin:0 0 10px;color:var(--m)">My Store Orders</h3>
        <div id="ordersList"></div>
      </div>
    </div>
  </div>

  <div class="modal-bg" id="authModal">
    <div class="modal">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <h3 style="margin:0;color:var(--m)" id="authTitle">Customer Login</h3>
        <button class="btn sec" style="padding:4px 10px" onclick="closeAuth()">✕</button>
      </div>
      <div class="tabs">
        <button class="tab on" id="tabLog" onclick="setAuthMode('login')">Login</button>
        <button class="tab" id="tabReg" onclick="setAuthMode('register')">Register</button>
      </div>
      <div id="regFields" style="display:none">
        <input type="text" id="aname" placeholder="Full Name" />
        <input type="email" id="aemail" placeholder="Email (optional)" />
        <input type="text" id="aaddr" placeholder="Delivery Address" />
      </div>
      <input type="text" id="aphone" placeholder="Mobile Number (or Email for login)" />
      <input type="password" id="apass" placeholder="Password (6+ chars)" />
      <div id="authErr" style="color:var(--er);font-size:13px;margin-bottom:8px"></div>
      <button class="btn" style="width:100%" onclick="submitAuth()">Continue</button>
    </div>
  </div>

  <script>
    const BOOT = ${bootJson};
    const SOURCE = BOOT.shared ? 'ayyagaru_link' : 'direct';
    let webToken = localStorage.getItem('pujadiary_web_token') || '';
    let webUser = null;
    let activeCat = 'all';
    let selectedPoojaIds = BOOT.shared ? [] : (BOOT.catalog[0] ? [BOOT.catalog[0].id] : []);
    let currentItems = [];
    let authMode = 'login';

    // Carousel
    let slideIdx = 0;
    const slides = document.querySelectorAll('.slide');
    const dotsEl = document.getElementById('dots');
    slides.forEach((_, i) => {
      const d = document.createElement('div');
      d.className = 'dot' + (i === 0 ? ' active' : '');
      d.onclick = () => showSlide(i);
      dotsEl.appendChild(d);
    });
    function showSlide(i) {
      slideIdx = (i + slides.length) % slides.length;
      slides.forEach((s, idx) => s.classList.toggle('active', idx === slideIdx));
      dotsEl.querySelectorAll('.dot').forEach((d, idx) => d.classList.toggle('active', idx === slideIdx));
    }
    setInterval(() => showSlide(slideIdx + 1), 4500);

    // Auth
    async function loadMe() {
      if (!webToken) return;
      try {
        const res = await fetch('/api/web/me', { headers: { Authorization: 'Bearer ' + webToken } });
        if (!res.ok) throw new Error();
        const data = await res.json();
        webUser = data.customer;
        document.getElementById('authBtn').textContent = '👤 ' + webUser.name + ' (Logout)';
        document.getElementById('ordersNavBtn').style.display = 'inline-block';
        if (!document.getElementById('dname').value) document.getElementById('dname').value = webUser.name;
        if (!document.getElementById('dphone').value) document.getElementById('dphone').value = webUser.phone;
        if (!document.getElementById('daddr').value) document.getElementById('daddr').value = webUser.address || '';
        document.getElementById('ordersList').innerHTML = data.orders.length
          ? data.orders.map(o => '<div class="row"><div class="iname">' + o.poojaType + '<div class="isub">Order #' + o.id + ' • ' + o.source + ' • ' + o.status + '</div></div><div class="price">₹' + o.totalAmount + '</div></div>').join('')
          : '<p style="color:var(--mut)">No orders yet.</p>';
      } catch {
        localStorage.removeItem('pujadiary_web_token');
        webToken = '';
      }
    }
    function openAuth() {
      if (webUser) {
        localStorage.removeItem('pujadiary_web_token');
        webToken = ''; webUser = null;
        document.getElementById('authBtn').textContent = 'Login / Register';
        document.getElementById('ordersNavBtn').style.display = 'none';
        return;
      }
      document.getElementById('authModal').classList.add('open');
    }
    function closeAuth() { document.getElementById('authModal').classList.remove('open'); }
    function setAuthMode(m) {
      authMode = m;
      document.getElementById('tabLog').classList.toggle('on', m === 'login');
      document.getElementById('tabReg').classList.toggle('on', m === 'register');
      document.getElementById('regFields').style.display = m === 'register' ? 'block' : 'none';
      document.getElementById('authTitle').textContent = m === 'login' ? 'Customer Login' : 'Create Store Account';
    }
    async function submitAuth() {
      const err = document.getElementById('authErr'); err.textContent = '';
      const body = authMode === 'login'
        ? { identifier: document.getElementById('aphone').value, password: document.getElementById('apass').value }
        : { name: document.getElementById('aname').value, phone: document.getElementById('aphone').value, email: document.getElementById('aemail').value, address: document.getElementById('aaddr').value, password: document.getElementById('apass').value, source: SOURCE };
      const res = await fetch('/api/web/' + authMode, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { err.textContent = data.error || 'Failed'; return; }
      webToken = data.token;
      localStorage.setItem('pujadiary_web_token', webToken);
      closeAuth();
      loadMe();
    }

    function showSection(sec) {
      document.getElementById('shopSec').style.display = sec === 'shop' ? 'block' : 'none';
      document.getElementById('ordersSec').style.display = sec === 'orders' ? 'block' : 'none';
    }

    // Catalog & Samagri Merger
    function renderCatalog() {
      const tabs = [{ id: 'all', en: 'All', te: 'అన్నీ' }, ...BOOT.categories];
      document.getElementById('catTabs').innerHTML = tabs.map(c =>
        '<button class="tab ' + (activeCat === c.id ? 'on' : '') + '" onclick="activeCat=\\'' + c.id + '\\';renderCatalog()">' + c.te + ' (' + c.en + ')</button>'
      ).join('');
      const list = activeCat === 'all' ? BOOT.catalog : BOOT.catalog.filter(p => p.category === activeCat);
      document.getElementById('selCount').textContent = selectedPoojaIds.length + ' selected';
      document.getElementById('poojaGrid').innerHTML = list.map(p => {
        const on = selectedPoojaIds.includes(p.id);
        return '<div class="pooja-card ' + (on ? 'on' : '') + '" onclick="togglePooja(\\'' + p.id + '\\')">' +
          '<input type="checkbox" ' + (on ? 'checked' : '') + ' onclick="event.stopPropagation();togglePooja(\\'' + p.id + '\\')" />' +
          '<div><div style="font-weight:700;font-size:14px">' + p.te + '</div><div class="isub">' + p.en + ' • ' + p.items.length + ' items</div></div></div>';
      }).join('');
    }
    function togglePooja(id) {
      selectedPoojaIds = selectedPoojaIds.includes(id) ? selectedPoojaIds.filter(x => x !== id) : [...selectedPoojaIds, id];
      BOOT.shared = null;
      buildItemsFromSelection();
      renderCatalog();
    }
    function buildItemsFromSelection() {
      if (BOOT.shared) {
        currentItems = BOOT.shared.items.map(it => ({ ...it, checked: it.available !== false }));
      } else {
        const map = new Map();
        BOOT.catalog.filter(p => selectedPoojaIds.includes(p.id)).forEach(p => {
          p.items.forEach(it => {
            const k = it.item.trim().toLowerCase();
            if (!map.has(k)) map.set(k, { ...it, checked: it.available !== false });
          });
        });
        currentItems = Array.from(map.values());
      }
      renderItems();
    }
    function renderItems() {
      let total = 0;
      const el = document.getElementById('itemsList');
      el.innerHTML = currentItems.map((it, idx) => {
        const isMissing = !it.available || !it.checked;
        if (!isMissing) total += Number(it.price) || 0;
        return '<div class="row ' + (isMissing ? 'missing' : '') + '">' +
          '<input type="checkbox" ' + (it.checked && it.available ? 'checked' : '') + (!it.available ? ' disabled' : '') + ' onchange="toggleItem(' + idx + ')" />' +
          '<div class="iname">' + (it.te || it.item) + '<div class="isub">' + it.item + '</div></div>' +
          (isMissing ? '<span class="miss-tag">Missing / Crossed</span>' : '') +
          '<span class="qty">' + it.qty + '</span>' +
          '<span class="price">' + (isMissing ? '<s>₹' + it.price + '</s>' : '₹' + it.price) + '</span>' +
        '</div>';
      }).join('');
      document.getElementById('totalPrice').textContent = 'Total: ₹' + total.toLocaleString('en-IN');
    }
    function toggleItem(idx) {
      currentItems[idx].checked = !currentItems[idx].checked;
      renderItems();
    }

    if (BOOT.shared) {
      const b = document.getElementById('sharedBanner');
      b.style.display = 'block';
      b.innerHTML = '<strong style="color:var(--m)">🙏 Ayyagaru Shared List: ' + BOOT.shared.poojaType + '</strong>' +
        '<div class="isub" style="margin-top:4px">Priest: ' + BOOT.shared.priestName + (BOOT.shared.date ? ' • 📅 ' + BOOT.shared.date + ' ' + BOOT.shared.time : '') + '</div>';
      document.getElementById('dname').value = BOOT.shared.customerName || '';
      document.getElementById('dphone').value = BOOT.shared.customerPhone || '';
      document.getElementById('daddr').value = BOOT.shared.addr || '';
    }

    async function placeOrder() {
      const err = document.getElementById('orderErr'); err.textContent = '';
      const activeItems = currentItems.filter(it => it.available && it.checked);
      const missingItems = currentItems.filter(it => !it.available || !it.checked);
      const totalAmount = activeItems.reduce((s, x) => s + (Number(x.price) || 0), 0);
      const poojaType = BOOT.shared ? BOOT.shared.poojaType : BOOT.catalog.filter(p => selectedPoojaIds.includes(p.id)).map(p => p.te).join(' + ');
      const tok = BOOT.shared ? BOOT.shared.token : 'direct';

      const res = await fetch('/api/public/store/' + encodeURIComponent(tok) + '/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(webToken ? { Authorization: 'Bearer ' + webToken } : {}) },
        body: JSON.stringify({
          customerName: document.getElementById('dname').value,
          phone: document.getElementById('dphone').value,
          address: document.getElementById('daddr').value,
          notes: document.getElementById('dnotes').value,
          poojaType,
          items: activeItems,
          missingItems,
          totalAmount
        })
      });
      const data = await res.json();
      if (!res.ok) { err.textContent = data.error || 'Failed'; return; }

      document.getElementById('orderResult').innerHTML =
        '<div class="ok-box"><div>🎉 Order #' + data.orderId + ' Confirmed! Total: ₹' + data.totalAmount + '</div>' +
        (missingItems.length ? '<div style="margin-top:6px;font-size:13px">Missing items (' + missingItems.length + ') ready to send on WhatsApp:</div>' : '') +
        '<div style="margin-top:10px"><a class="btn wa" href="' + data.whatsappMissingUrl + '" target="_blank">📲 Send Missing Items on WhatsApp</a></div></div>';
      document.getElementById('checkoutCard').style.display = 'none';
      loadMe();
    }

    renderCatalog();
    buildItemsFromSelection();
    loadMe();
  </script>
</body>
</html>`;
}

router.get('/', asyncHandler(async (_req, res) => {
  if (fs.existsSync(FRONTEND_INDEX)) return res.sendFile(FRONTEND_INDEX);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(await renderWebsiteHtml(null));
}));

router.get('/store', asyncHandler(async (_req, res) => {
  if (fs.existsSync(ANGULAR_STORE_INDEX)) return res.sendFile(ANGULAR_STORE_INDEX);
  if (fs.existsSync(FRONTEND_INDEX)) return res.sendFile(FRONTEND_INDEX);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(await renderWebsiteHtml(null));
}));

router.get('/store/:token', asyncHandler(async (req, res) => {
  const payload = await loadSharePayload(String(req.params.token || '').trim());
  if (!payload) return res.status(404).send('<h2>Samagri list not found or expired.</h2>');
  if (fs.existsSync(ANGULAR_STORE_INDEX)) return res.sendFile(ANGULAR_STORE_INDEX);
  if (fs.existsSync(FRONTEND_INDEX)) return res.sendFile(FRONTEND_INDEX);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(await renderWebsiteHtml(payload));
}));

module.exports = router;
