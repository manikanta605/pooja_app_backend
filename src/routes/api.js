const express = require('express');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { query, runTx } = require('../db.postgres');
const { authRequired } = require('../middleware/auth');
const { extractSamagriFromImage } = require('../reducto');

const router = express.Router();
router.use(authRequired);

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const todayIso = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const YEARLY_PRICE = 1299;
const SUPER_ADMIN_PHONE = process.env.SUPER_ADMIN_PHONE || '9014383429';
const SUPER_ADMIN_EMAIL = (process.env.SUPER_ADMIN_EMAIL || 'charymani01@gmail.com').trim().toLowerCase();

function normalizePhone10(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function isSuperAdminUser(user) {
  const phoneMatch = normalizePhone10(user?.phone) === normalizePhone10(SUPER_ADMIN_PHONE);
  const emailMatch = String(user?.email || '').trim().toLowerCase() === SUPER_ADMIN_EMAIL;
  return phoneMatch && emailMatch;
}

async function requireSuperAdmin(req, res, next) {
  try {
    const { rows } = await query('SELECT phone, email FROM users WHERE id = $1', [req.userId]);
    if (!isSuperAdminUser(rows[0])) {
      return res.status(403).json({ error: 'Super Admin access required (phone & email mismatch)' });
    }
    next();
  } catch (err) {
    next(err);
  }
}

function getSubInfo(user) {
  const active =
    Boolean(user?.sub_active) &&
    Boolean(user?.sub_expires_at) &&
    new Date(user.sub_expires_at).getTime() > Date.now();
  const plan = user?.sub_plan || 'yearly_1299';
  const isTrial = active && plan === 'trial_1m';
  const isPaid = active && plan !== 'trial_1m';
  return {
    active,
    isTrial,
    isPaid,
    plan,
    price: YEARLY_PRICE,
    expiresAt: user?.sub_expires_at || '',
  };
}

async function requireSubscription(req, res, next) {
  try {
    const { rows } = await query('SELECT sub_active, sub_plan, sub_expires_at FROM users WHERE id = $1', [req.userId]);
    if (!getSubInfo(rows[0]).isPaid) {
      return res.status(403).json({
        error: 'Yearly ₹1,299 subscription required',
        code: 'SUBSCRIPTION_REQUIRED',
      });
    }
    next();
  } catch (err) {
    next(err);
  }
}

async function requireTrialOrPaid(req, res, next) {
  try {
    const { rows } = await query('SELECT sub_active, sub_plan, sub_expires_at FROM users WHERE id = $1', [req.userId]);
    if (!getSubInfo(rows[0]).active) {
      return res.status(403).json({
        error: 'Trial expired. Yearly ₹1,299 subscription required',
        code: 'SUBSCRIPTION_REQUIRED',
      });
    }
    next();
  } catch (err) {
    next(err);
  }
}

async function loadCatalogFromDb() {
  const { rows: categories } = await query('SELECT id, en, te FROM pooja_categories ORDER BY sort_order');
  const { rows: poojas } = await query('SELECT id, category, en, te, image_data FROM pooja_catalog ORDER BY sort_order');
  const { rows: allItems } = await query(
    'SELECT id, pooja_id, item, qty, te, price, available, image_data FROM pooja_catalog_items ORDER BY id'
  );
  const byPooja = new Map();
  for (const it of allItems) {
    if (!byPooja.has(it.pooja_id)) byPooja.set(it.pooja_id, []);
    byPooja.get(it.pooja_id).push({
      id: it.id,
      item: it.item,
      qty: it.qty,
      te: it.te,
      price: it.price ?? 40,
      available: Boolean(it.available ?? 1),
      imageData: it.image_data || '',
    });
  }
  const catalog = poojas.map((p) => ({
    ...p,
    imageData: p.image_data || '',
    items: byPooja.get(p.id) || [],
  }));
  return { categories, catalog };
}

router.get('/catalog', asyncHandler(async (_req, res) => {
  res.json(await loadCatalogFromDb());
}));

async function insertMissingCatalogItems(poojaId, items) {
  const { rows: existingRows } = await query(
    'SELECT LOWER(item) AS k FROM pooja_catalog_items WHERE pooja_id = $1',
    [poojaId]
  );
  const existing = new Set(existingRows.map((r) => r.k));
  const added = [];
  for (const it of items) {
    const item = String(it.item || '').trim();
    const te = String(it.te || item).trim() || item;
    const qty = String(it.qty || '1').trim() || '1';
    if (!item || existing.has(item.toLowerCase())) continue;
    existing.add(item.toLowerCase());
    const { rows } = await query(
      'INSERT INTO pooja_catalog_items (pooja_id, item, qty, te) VALUES ($1, $2, $3, $4) RETURNING id',
      [poojaId, item, qty, te]
    );
    added.push({ id: Number(rows[0].id), item, qty, te, imageData: '' });
  }
  return added;
}

router.post('/catalog/poojas', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const category = String(req.body?.category || 'Vratham').trim() || 'Vratham';
  const en = String(req.body?.en || '').trim();
  const te = String(req.body?.te || en).trim() || en;
  const imageData = String(req.body?.imageData || '');
  const autoExtract = Boolean(req.body?.autoExtract && imageData);
  if (en.length < 2) {
    return res.status(400).json({ error: 'Pooja name required' });
  }
  const id = `custom-${Date.now()}`;
  await query(
    'INSERT INTO pooja_catalog (id, category, en, te, sort_order, image_data) VALUES ($1, $2, $3, $4, 999, $5)',
    [id, category, en, te, imageData]
  );

  let extractedItems = [];
  let extractWarning = '';
  if (autoExtract) {
    try {
      const ext = await extractSamagriFromImage(imageData);
      extractedItems = await insertMissingCatalogItems(id, ext.items);
    } catch (e) {
      extractWarning = e.message || 'Extraction skipped';
    }
  }

  res.status(201).json({
    ok: true,
    pooja: { id, category, en, te, imageData, items: extractedItems },
    extractedCount: extractedItems.length,
    ...(extractWarning ? { extractWarning } : {}),
  });
}));

router.post('/catalog/extract-samagri', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const poojaId = String(req.body?.poojaId || '').trim();
  const imageData = String(req.body?.imageData || '');
  if (!poojaId || !imageData) {
    return res.status(400).json({ error: 'Pooja ID and image are required' });
  }
  const { rows: exists } = await query('SELECT id FROM pooja_catalog WHERE id = $1', [poojaId]);
  if (!exists[0]) return res.status(404).json({ error: 'Pooja not found' });

  const ext = await extractSamagriFromImage(imageData);
  const addedItems = await insertMissingCatalogItems(poojaId, ext.items);
  res.status(201).json({
    ok: true,
    poojaId,
    totalExtracted: ext.items.length,
    addedItems,
    extracted: ext,
  });
}));

router.post('/catalog/items', requireSubscription, asyncHandler(async (req, res) => {
  const poojaId = String(req.body?.poojaId || '').trim();
  const item = String(req.body?.item || '').trim();
  const te = String(req.body?.te || item).trim() || item;
  const qty = String(req.body?.qty || '1').trim() || '1';
  const imageData = String(req.body?.imageData || '');
  if (!poojaId || !item) {
    return res.status(400).json({ error: 'Pooja and item name required' });
  }
  const { rows: exists } = await query('SELECT id FROM pooja_catalog WHERE id = $1', [poojaId]);
  if (!exists[0]) return res.status(404).json({ error: 'Pooja not found' });

  const { rows } = await query(
    'INSERT INTO pooja_catalog_items (pooja_id, item, qty, te, image_data) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [poojaId, item, qty, te, imageData]
  );
  res.status(201).json({
    ok: true,
    poojaId,
    item: { id: Number(rows[0].id), item, qty, te, imageData },
  });
}));

router.put('/catalog/items/:id', requireSubscription, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const qty = String(req.body?.qty || '').trim();
  const item = req.body?.item !== undefined ? String(req.body.item).trim() : undefined;
  const te = req.body?.te !== undefined ? String(req.body.te).trim() : undefined;
  const imageData = req.body?.imageData !== undefined ? String(req.body.imageData) : undefined;
  if (!id || !qty) {
    return res.status(400).json({ error: 'Item id and quantity required' });
  }
  const { rows } = await query(
    `UPDATE pooja_catalog_items
     SET qty = $1,
         item = COALESCE(NULLIF($2, ''), item),
         te = COALESCE(NULLIF($3, ''), te),
         image_data = COALESCE($4, image_data)
     WHERE id = $5
     RETURNING id, pooja_id AS "poojaId", item, te, qty, image_data AS "imageData"`,
    [qty, item ?? '', te ?? '', imageData ?? null, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Catalog item not found' });
  res.json({ ok: true, item: rows[0] });
}));

router.get('/bootstrap', asyncHandler(async (req, res) => {
  const uid = req.userId;
  const { rows: userRows } = await query('SELECT * FROM users WHERE id = $1', [uid]);
  let user = userRows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (!user.sub_expires_at && !user.sub_active) {
    const trialExpires = new Date();
    trialExpires.setDate(trialExpires.getDate() + 30);
    await query('UPDATE users SET sub_active = 1, sub_plan = $1, sub_expires_at = $2 WHERE id = $3', [
      'trial_1m',
      trialExpires.toISOString(),
      uid,
    ]);
    const refreshed = await query('SELECT * FROM users WHERE id = $1', [uid]);
    user = refreshed.rows[0];
  }

  if (!user.referral_code) {
    const generatedCode = `PD${1000 + Number(uid)}`;
    await query('UPDATE users SET referral_code = $1 WHERE id = $2', [generatedCode, uid]);
    user.referral_code = generatedCode;
  }

  const [
    typesRes,
    customersRes,
    bookingsRes,
    samagriRes,
    checksRes,
    paymentsRes,
    remindersRes,
    ritualsRes,
    stockRes,
    refCountRes,
    walletTxRes,
    catalogData,
  ] = await Promise.all([
    query('SELECT name FROM puja_types WHERE user_id = $1 ORDER BY id', [uid]),
    query('SELECT id, name, phone, gotram, addr, family, notes FROM customers WHERE user_id = $1 ORDER BY id DESC', [uid]),
    query(
      'SELECT id, cid, type, date, time, addr, total, adv, status, notes, items_json, share_token FROM bookings WHERE user_id = $1 ORDER BY date, time',
      [uid]
    ),
    query('SELECT id, puja, name, qty, done FROM samagri WHERE user_id = $1 ORDER BY id', [uid]),
    query('SELECT item_key, done FROM samagri_checks WHERE user_id = $1', [uid]),
    query('SELECT id, kind, booking_id AS "bookingId", title, amount, mode, date FROM payments WHERE user_id = $1 ORDER BY id DESC', [uid]),
    query('SELECT id, title, date, time, done FROM reminders WHERE user_id = $1 ORDER BY date, time', [uid]),
    query('SELECT id, family, gotram, type, date, tithi, reminder_date AS "reminderDate" FROM rituals WHERE user_id = $1 ORDER BY date', [uid]),
    query('SELECT id, name, qty, unit, min_qty AS "minQty" FROM stock WHERE user_id = $1 ORDER BY id DESC', [uid]),
    query('SELECT COUNT(*)::int AS cnt FROM users WHERE referred_by = $1', [uid]),
    query('SELECT id, type, amount, note, created_at AS "createdAt" FROM wallet_transactions WHERE user_id = $1 ORDER BY id DESC LIMIT 30', [uid]),
    loadCatalogFromDb(),
  ]);

  const bookings = bookingsRes.rows.map((b) => {
    let items = [];
    try { items = JSON.parse(b.items_json || '[]'); } catch {}
    return {
      id: b.id,
      cid: b.cid,
      type: b.type,
      date: b.date,
      time: b.time,
      addr: b.addr,
      total: b.total,
      adv: b.adv,
      status: b.status,
      notes: b.notes,
      items,
      shareToken: b.share_token || '',
    };
  });

  const samagriChecks = {};
  for (const r of checksRes.rows) samagriChecks[r.item_key] = Boolean(r.done);

  res.json({
    lang: user.lang === 'en' ? 'en' : 'te',
    phone: user.phone,
    profile: {
      name: user.name,
      phone: user.phone,
      email: user.email || '',
      addr: user.addr || '',
      locations: user.locations || '',
      notify: Boolean(user.notify),
    },
    subscription: getSubInfo(user),
    referral: {
      code: user.referral_code || '',
      walletBalance: Number(user.wallet_balance || 0),
      referredCount: refCountRes.rows[0]?.cnt || 0,
      transactions: walletTxRes.rows.map((tx) => ({
        id: tx.id,
        type: tx.type,
        amount: Number(tx.amount),
        note: tx.note || '',
        createdAt: tx.createdAt,
      })),
    },
    types: typesRes.rows.map((r) => r.name),
    customers: customersRes.rows,
    bookings,
    samagri: samagriRes.rows.map((r) => ({ ...r, done: Boolean(r.done) })),
    samagriChecks,
    payments: paymentsRes.rows,
    reminders: remindersRes.rows.map((r) => ({ ...r, done: Boolean(r.done) })),
    rituals: ritualsRes.rows,
    stock: stockRes.rows,
    categories: catalogData.categories,
    catalog: catalogData.catalog,
  });
}));

/* Profile */
router.put('/profile', asyncHandler(async (req, res) => {
  const uid = req.userId;
  const { rows } = await query('SELECT * FROM users WHERE id = $1', [uid]);
  const cur = rows[0];
  if (!cur) return res.status(404).json({ error: 'User not found' });

  const name = req.body?.name !== undefined ? String(req.body.name).trim() : cur.name;
  const phone = req.body?.phone !== undefined ? String(req.body.phone).trim() : cur.phone;
  const email = req.body?.email !== undefined ? String(req.body.email).trim().toLowerCase() : (cur.email || '');
  const addr = req.body?.addr !== undefined ? String(req.body.addr).trim() : (cur.addr || '');
  const locations = req.body?.locations !== undefined ? String(req.body.locations).trim() : (cur.locations || '');
  const notify = req.body?.notify !== undefined ? (req.body.notify ? 1 : 0) : cur.notify;
  const lang = req.body?.lang === 'en' ? 'en' : req.body?.lang === 'te' ? 'te' : cur.lang;

  if (!isSuperAdminUser(cur)) {
    if (
      normalizePhone10(phone) === normalizePhone10(SUPER_ADMIN_PHONE) ||
      email === SUPER_ADMIN_EMAIL
    ) {
      return res.status(403).json({ error: 'This phone/email is reserved' });
    }
  }

  await query(
    'UPDATE users SET name=$1, phone=$2, email=$3, addr=$4, locations=$5, notify=$6, lang=$7 WHERE id=$8',
    [name, phone, email, addr, locations, notify, lang, uid]
  );

  res.json({ ok: true, profile: { name, phone, email, addr, locations, notify: Boolean(notify) }, lang });
}));

/* Subscription */
router.post('/subscription/activate', asyncHandler(async (req, res) => {
  const uid = req.userId;
  const startedAt = new Date().toISOString();
  const expDate = new Date();
  expDate.setFullYear(expDate.getFullYear() + 1);
  const expiresAt = expDate.toISOString();

  await runTx(async (client) => {
    const { rows: uRows } = await client.query('SELECT id, name, referred_by FROM users WHERE id = $1', [uid]);
    const curUser = uRows[0];

    await client.query('UPDATE users SET sub_active = 1, sub_plan = $1, sub_expires_at = $2 WHERE id = $3', [
      'yearly_1299',
      expiresAt,
      uid,
    ]);
    await client.query(
      'INSERT INTO subscriptions (user_id, plan, amount, status, started_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [uid, 'yearly_1299', YEARLY_PRICE, 'active', startedAt, expiresAt]
    );

    // Credit 5% referral commission to referrer's wallet on subscription
    if (curUser?.referred_by) {
      const { rows: alreadyRows } = await client.query(
        "SELECT id FROM wallet_transactions WHERE user_id = $1 AND from_user_id = $2 AND type = 'commission'",
        [curUser.referred_by, uid]
      );
      if (!alreadyRows[0]) {
        const commission = Number((YEARLY_PRICE * 0.05).toFixed(2));
        await client.query('UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE id = $2', [
          commission,
          curUser.referred_by,
        ]);
        await client.query(
          'INSERT INTO wallet_transactions (user_id, from_user_id, type, amount, note) VALUES ($1, $2, $3, $4, $5)',
          [
            curUser.referred_by,
            uid,
            'commission',
            commission,
            `5% referral commission from ${curUser.name} (₹${YEARLY_PRICE} plan)`,
          ]
        );
      }
    }
  });

  res.json({
    ok: true,
    subscription: { active: true, isTrial: false, isPaid: true, plan: 'yearly_1299', price: YEARLY_PRICE, expiresAt },
  });
}));

/* Referral Wallet */
router.post('/wallet/withdraw', asyncHandler(async (req, res) => {
  const uid = req.userId;
  const amount = Number(req.body?.amount);
  const note = String(req.body?.note || 'Wallet withdrawal').trim();
  if (!(amount > 0)) return res.status(400).json({ error: 'Valid withdrawal amount required' });

  const result = await runTx(async (client) => {
    const { rows } = await client.query('SELECT wallet_balance FROM users WHERE id = $1 FOR UPDATE', [uid]);
    const bal = Number(rows[0]?.wallet_balance || 0);
    if (amount > bal) {
      throw Object.assign(new Error('Insufficient wallet balance'), { status: 400 });
    }
    const nextBal = Number((bal - amount).toFixed(2));
    await client.query('UPDATE users SET wallet_balance = $1 WHERE id = $2', [nextBal, uid]);
    const txRes = await client.query(
      'INSERT INTO wallet_transactions (user_id, from_user_id, type, amount, note) VALUES ($1, NULL, $2, $3, $4) RETURNING id, type, amount, note, created_at AS "createdAt"',
      [uid, 'withdrawal', amount, note]
    );
    return { walletBalance: nextBal, transaction: txRes.rows[0] };
  });

  res.status(201).json({ ok: true, ...result });
}));

/* Puja Types */
router.post('/types', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (name.length < 2) return res.status(400).json({ error: 'Name too short' });
  await query('INSERT INTO puja_types (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id, name) DO NOTHING', [
    req.userId,
    name,
  ]);
  res.status(201).json({ ok: true, name });
}));

router.delete('/types/:name', asyncHandler(async (req, res) => {
  await query('DELETE FROM puja_types WHERE user_id = $1 AND name = $2', [req.userId, req.params.name]);
  res.json({ ok: true });
}));

/* Customers */
router.post('/customers', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const gotram = String(req.body?.gotram || '-').trim() || '-';
  const addr = String(req.body?.addr || '-').trim() || '-';
  const family = String(req.body?.family || '').trim();
  const notes = String(req.body?.notes || '').trim();

  if (name.length < 2 || !/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Valid name and 10-digit phone required' });
  }
  const { rows } = await query(
    'INSERT INTO customers (user_id, name, phone, gotram, addr, family, notes) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [req.userId, name, phone, gotram, addr, family, notes]
  );
  res.status(201).json({ id: Number(rows[0].id), name, phone, gotram, addr, family, notes });
}));

router.put('/customers/:id', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const gotram = String(req.body?.gotram || '-').trim() || '-';
  const addr = String(req.body?.addr || '-').trim() || '-';
  const family = String(req.body?.family || '').trim();
  const notes = String(req.body?.notes || '').trim();

  if (name.length < 2 || !/^[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Valid name and 10-digit phone required' });
  }
  const result = await query(
    'UPDATE customers SET name=$1, phone=$2, gotram=$3, addr=$4, family=$5, notes=$6 WHERE id=$7 AND user_id=$8',
    [name, phone, gotram, addr, family, notes, id, req.userId]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Customer not found' });
  res.json({ id, name, phone, gotram, addr, family, notes });
}));

router.delete('/customers/:id', asyncHandler(async (req, res) => {
  await query('DELETE FROM customers WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.userId]);
  res.json({ ok: true });
}));

/* Bookings */
router.post('/bookings', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const uid = req.userId;
  const { cid, newCustomer, type, date, time, addr, total, adv = 0, notes = '', items = [] } = req.body || {};
  const safeItems = Array.isArray(items) ? items : [];
  const itemsJson = JSON.stringify(safeItems);

  if (
    !type ||
    !/^\d{4}-\d{2}-\d{2}$/.test(String(date)) ||
    !/^\d{2}:\d{2}$/.test(String(time)) ||
    !(Number(total) > 0) ||
    Number(adv) > Number(total)
  ) {
    return res.status(400).json({ error: 'Invalid booking details' });
  }

  const result = await runTx(async (client) => {
    let targetCid = Number(cid);
    let createdCustomer = null;
    if (newCustomer) {
      const cn = String(newCustomer.name || '').trim();
      const cp = String(newCustomer.phone || '').trim();
      const cg = String(newCustomer.gotram || '-').trim() || '-';
      if (cn.length < 2 || !/^[6-9]\d{9}$/.test(cp)) {
        throw Object.assign(new Error('Invalid customer details'), { status: 400 });
      }
      const cRes = await client.query(
        'INSERT INTO customers (user_id, name, phone, gotram, addr) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [uid, cn, cp, cg, String(addr || '-').trim() || '-']
      );
      targetCid = Number(cRes.rows[0].id);
      createdCustomer = { id: targetCid, name: cn, phone: cp, gotram: cg, addr: String(addr || '-').trim() || '-' };
    }

    const { rows: custRows } = await client.query('SELECT id, name FROM customers WHERE id = $1 AND user_id = $2', [
      targetCid,
      uid,
    ]);
    const cust = custRows[0];
    if (!cust) throw Object.assign(new Error('Customer not found'), { status: 404 });

    const shareToken = crypto.randomBytes(6).toString('hex');
    const bRes = await client.query(
      `INSERT INTO bookings (user_id, cid, type, date, time, addr, total, adv, status, notes, items_json, share_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [
        uid,
        targetCid,
        String(type),
        String(date),
        String(time),
        String(addr || '-').trim(),
        Number(total),
        Number(adv) || 0,
        'upcoming',
        String(notes || '').trim(),
        itemsJson,
        shareToken,
      ]
    );
    const bookingId = Number(bRes.rows[0].id);

    let createdPayment = null;
    if (Number(adv) > 0) {
      const title = `${cust.name} - Advance`;
      const td = todayIso();
      const pRes = await client.query(
        'INSERT INTO payments (user_id, kind, booking_id, title, amount, mode, date) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
        [uid, 'income', bookingId, title, Number(adv), 'Cash', td]
      );
      createdPayment = {
        id: Number(pRes.rows[0].id),
        kind: 'income',
        bookingId,
        title,
        amount: Number(adv),
        mode: 'Cash',
        date: td,
      };
    }

    return {
      booking: {
        id: bookingId,
        cid: targetCid,
        type: String(type),
        date: String(date),
        time: String(time),
        addr: String(addr || '-').trim(),
        total: Number(total),
        adv: Number(adv) || 0,
        status: 'upcoming',
        notes: String(notes || '').trim(),
        items: safeItems,
        shareToken,
      },
      customer: createdCustomer,
      payment: createdPayment,
    };
  });

  res.status(201).json(result);
}));

router.put('/bookings/:id', requireTrialOrPaid, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { cid, type, date, time, addr, total, adv = 0, notes = '', items } = req.body || {};
  if (
    !type ||
    !/^\d{4}-\d{2}-\d{2}$/.test(String(date)) ||
    !/^\d{2}:\d{2}$/.test(String(time)) ||
    !(Number(total) > 0) ||
    Number(adv) > Number(total)
  ) {
    return res.status(400).json({ error: 'Invalid booking details' });
  }
  const { rows: curRows } = await query('SELECT items_json FROM bookings WHERE id = $1 AND user_id = $2', [
    id,
    req.userId,
  ]);
  const cur = curRows[0];
  if (!cur) return res.status(404).json({ error: 'Booking not found' });

  const itemsJson = Array.isArray(items) ? JSON.stringify(items) : cur.items_json || '[]';
  await query(
    'UPDATE bookings SET cid=$1, type=$2, date=$3, time=$4, addr=$5, total=$6, adv=$7, notes=$8, items_json=$9 WHERE id=$10 AND user_id=$11',
    [
      Number(cid),
      String(type),
      String(date),
      String(time),
      String(addr || '-').trim(),
      Number(total),
      Number(adv) || 0,
      String(notes || '').trim(),
      itemsJson,
      id,
      req.userId,
    ]
  );
  const { rows: bRows } = await query(
    'SELECT id, cid, type, date, time, addr, total, adv, status, notes, items_json, share_token FROM bookings WHERE id = $1',
    [id]
  );
  const b = bRows[0];
  let parsedItems = [];
  try { parsedItems = JSON.parse(b.items_json || '[]'); } catch {}
  res.json({
    id: b.id,
    cid: b.cid,
    type: b.type,
    date: b.date,
    time: b.time,
    addr: b.addr,
    total: b.total,
    adv: b.adv,
    status: b.status,
    notes: b.notes,
    items: parsedItems,
    shareToken: b.share_token || '',
  });
}));

router.patch('/bookings/:id/items/:index/toggle', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const idx = Number(req.params.index);
  const { rows } = await query('SELECT items_json FROM bookings WHERE id = $1 AND user_id = $2', [id, req.userId]);
  const b = rows[0];
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  let items = [];
  try { items = JSON.parse(b.items_json || '[]'); } catch {}
  if (!items[idx]) return res.status(404).json({ error: 'Item not found' });
  items[idx] = { ...items[idx], done: !items[idx].done };
  await query('UPDATE bookings SET items_json = $1 WHERE id = $2', [JSON.stringify(items), id]);
  res.json({ ok: true, items });
}));

router.patch('/bookings/:id/status', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || '');
  if (!['upcoming', 'completed', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const result = await query('UPDATE bookings SET status=$1 WHERE id=$2 AND user_id=$3', [status, id, req.userId]);
  if (!result.rowCount) return res.status(404).json({ error: 'Booking not found' });
  res.json({ ok: true, id, status });
}));

router.post('/bookings/:id/payments', requireSubscription, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const amount = Number(req.body?.amount);
  const mode = ['Cash', 'UPI', 'Bank'].includes(req.body?.mode) ? req.body.mode : 'UPI';
  if (!(amount > 0)) return res.status(400).json({ error: 'Valid amount required' });

  const result = await runTx(async (client) => {
    const { rows: bRows } = await client.query('SELECT * FROM bookings WHERE id = $1 AND user_id = $2', [id, req.userId]);
    const b = bRows[0];
    if (!b) throw Object.assign(new Error('Booking not found'), { status: 404 });
    const { rows: custRows } = await client.query('SELECT name FROM customers WHERE id = $1', [b.cid]);
    const cust = custRows[0];
    const newAdv = Math.min(b.total, b.adv + amount);
    await client.query('UPDATE bookings SET adv = $1 WHERE id = $2', [newAdv, id]);
    const title = `${cust?.name ?? ''} - ${b.type}`;
    const td = todayIso();
    const pRes = await client.query(
      'INSERT INTO payments (user_id, kind, booking_id, title, amount, mode, date) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [req.userId, 'income', id, title, amount, mode, td]
    );
    return {
      adv: newAdv,
      payment: { id: Number(pRes.rows[0].id), kind: 'income', bookingId: id, title, amount, mode, date: td },
    };
  });

  res.status(201).json(result);
}));

/* Samagri */
router.post('/samagri', requireSubscription, asyncHandler(async (req, res) => {
  const puja = String(req.body?.puja || '').trim();
  const name = String(req.body?.name || '').trim();
  const qty = String(req.body?.qty || '1').trim() || '1';
  if (!puja || !name) return res.status(400).json({ error: 'Puja and item name required' });
  const { rows } = await query(
    'INSERT INTO samagri (user_id, puja, name, qty, done) VALUES ($1, $2, $3, $4, 0) RETURNING id',
    [req.userId, puja, name, qty]
  );
  res.status(201).json({ id: Number(rows[0].id), puja, name, qty, done: false });
}));

router.patch('/samagri/:id/toggle', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = await query('SELECT done FROM samagri WHERE id = $1 AND user_id = $2', [id, req.userId]);
  const row = rows[0];
  if (!row) return res.status(404).json({ error: 'Item not found' });
  const done = row.done ? 0 : 1;
  await query('UPDATE samagri SET done = $1 WHERE id = $2', [done, id]);
  res.json({ id, done: Boolean(done) });
}));

router.post('/samagri/mark-all', asyncHandler(async (req, res) => {
  const puja = String(req.body?.puja || '').trim();
  await query('UPDATE samagri SET done = 1 WHERE user_id = $1 AND puja = $2', [req.userId, puja]);
  res.json({ ok: true });
}));

router.put('/samagri/checks', asyncHandler(async (req, res) => {
  const checks = req.body?.checks;
  if (!checks || typeof checks !== 'object') {
    return res.status(400).json({ error: 'checks object required' });
  }
  await runTx(async (client) => {
    for (const [k, v] of Object.entries(checks)) {
      await client.query(
        'INSERT INTO samagri_checks (user_id, item_key, done) VALUES ($1, $2, $3) ON CONFLICT (user_id, item_key) DO UPDATE SET done = EXCLUDED.done',
        [req.userId, String(k), v ? 1 : 0]
      );
    }
  });
  res.json({ ok: true });
}));

router.delete('/samagri/:id', asyncHandler(async (req, res) => {
  await query('DELETE FROM samagri WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.userId]);
  res.json({ ok: true });
}));

router.put('/samagri/:id', requireSubscription, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const qty = String(req.body?.qty || '').trim();
  const name = req.body?.name !== undefined ? String(req.body.name).trim() : undefined;
  if (!id || !qty) return res.status(400).json({ error: 'Valid id and quantity required' });
  const { rows } = await query(
    `UPDATE samagri
     SET qty = $1,
         name = COALESCE(NULLIF($2, ''), name)
     WHERE id = $3 AND user_id = $4
     RETURNING id, puja, name, qty, done`,
    [qty, name ?? '', id, req.userId]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Item not found' });
  res.json({ ...rows[0], done: Boolean(rows[0].done) });
}));

/* Payments */
router.post('/payments', requireSubscription, asyncHandler(async (req, res) => {
  const kind = req.body?.kind === 'expense' ? 'expense' : 'income';
  const title = String(req.body?.title || '').trim();
  const amount = Number(req.body?.amount);
  const mode = ['Cash', 'UPI', 'Bank'].includes(req.body?.mode) ? req.body.mode : 'UPI';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date)) ? String(req.body.date) : todayIso();
  if (!title || !(amount > 0)) return res.status(400).json({ error: 'Valid title and amount required' });
  const { rows } = await query(
    'INSERT INTO payments (user_id, kind, title, amount, mode, date) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [req.userId, kind, title, amount, mode, date]
  );
  res.status(201).json({ id: Number(rows[0].id), kind, title, amount, mode, date });
}));

/* Reminders */
router.post('/reminders', requireSubscription, asyncHandler(async (req, res) => {
  const title = String(req.body?.title || '').trim();
  const date = String(req.body?.date || '').trim();
  const time = String(req.body?.time || '').trim();
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'Valid title, date, and time required' });
  }
  const { rows } = await query(
    'INSERT INTO reminders (user_id, title, date, time, done) VALUES ($1, $2, $3, $4, 0) RETURNING id',
    [req.userId, title, date, time]
  );
  res.status(201).json({ id: Number(rows[0].id), title, date, time, done: false });
}));

router.patch('/reminders/:id/toggle', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = await query('SELECT done FROM reminders WHERE id = $1 AND user_id = $2', [id, req.userId]);
  const row = rows[0];
  if (!row) return res.status(404).json({ error: 'Reminder not found' });
  const done = row.done ? 0 : 1;
  await query('UPDATE reminders SET done = $1 WHERE id = $2', [done, id]);
  res.json({ id, done: Boolean(done) });
}));

router.delete('/reminders/:id', asyncHandler(async (req, res) => {
  await query('DELETE FROM reminders WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.userId]);
  res.json({ ok: true });
}));

/* Rituals */
router.post('/rituals', requireSubscription, asyncHandler(async (req, res) => {
  const family = String(req.body?.family || '').trim();
  const gotram = String(req.body?.gotram || '-').trim() || '-';
  const type = String(req.body?.type || '').trim();
  const date = String(req.body?.date || '').trim();
  const tithi = String(req.body?.tithi || '-').trim() || '-';
  const reminderDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.reminderDate)) ? String(req.body.reminderDate) : date;
  if (!family || !type || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Family, ritual type, and valid date required' });
  }
  const { rows } = await query(
    'INSERT INTO rituals (user_id, family, gotram, type, date, tithi, reminder_date) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [req.userId, family, gotram, type, date, tithi, reminderDate]
  );
  res.status(201).json({ id: Number(rows[0].id), family, gotram, type, date, tithi, reminderDate });
}));

router.delete('/rituals/:id', asyncHandler(async (req, res) => {
  await query('DELETE FROM rituals WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.userId]);
  res.json({ ok: true });
}));

/* Stock */
router.post('/stock', requireSubscription, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const qty = Number(req.body?.qty);
  const unit = String(req.body?.unit || 'pcs').trim() || 'pcs';
  const minQty = Number(req.body?.minQty) || 0;
  if (!name || isNaN(qty) || qty < 0) return res.status(400).json({ error: 'Valid item name and quantity required' });
  const { rows } = await query(
    'INSERT INTO stock (user_id, name, qty, unit, min_qty) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [req.userId, name, qty, unit, minQty]
  );
  res.status(201).json({ id: Number(rows[0].id), name, qty, unit, minQty });
}));

router.patch('/stock/:id/adjust', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const delta = Number(req.body?.delta) || 0;
  const { rows } = await query('SELECT qty FROM stock WHERE id = $1 AND user_id = $2', [id, req.userId]);
  const row = rows[0];
  if (!row) return res.status(404).json({ error: 'Stock item not found' });
  const qty = Math.max(0, row.qty + delta);
  await query('UPDATE stock SET qty = $1 WHERE id = $2', [qty, id]);
  res.json({ id, qty });
}));

router.delete('/stock/:id', asyncHandler(async (req, res) => {
  await query('DELETE FROM stock WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.userId]);
  res.json({ ok: true });
}));

/* Store Share Links & Delivery Orders */
router.post('/store/share', requireSubscription, asyncHandler(async (req, res) => {
  const poojaType = String(req.body?.poojaType || 'Pooja Samagri').trim();
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: 'Items required' });
  const token = crypto.randomBytes(6).toString('hex');
  await query('INSERT INTO shared_lists (token, user_id, pooja_type, items_json) VALUES ($1, $2, $3, $4)', [
    token,
    req.userId,
    poojaType,
    JSON.stringify(items),
  ]);
  res.status(201).json({ ok: true, token });
}));

router.get('/store/orders', asyncHandler(async (req, res) => {
  const { rows } = await query(
    'SELECT id, token, booking_id AS "bookingId", customer_name AS "customerName", phone, address, pooja_type AS "poojaType", items_json, notes, status, created_at AS "createdAt" FROM store_orders WHERE user_id = $1 ORDER BY id DESC',
    [req.userId]
  );
  res.json(
    rows.map((r) => {
      let items = [];
      try { items = JSON.parse(r.items_json || '[]'); } catch {}
      return {
        id: r.id,
        token: r.token,
        bookingId: r.bookingId,
        customerName: r.customerName,
        phone: r.phone,
        address: r.address,
        poojaType: r.poojaType,
        items,
        notes: r.notes,
        status: r.status,
        createdAt: r.createdAt,
      };
    })
  );
}));

/* Super Admin: Subscription & Payment Overview */
router.get('/super-admin/subscriptions', requireSuperAdmin, asyncHandler(async (req, res) => {
  const { rows: userRows } = await query(
    'SELECT id, name, phone, email, username, password_hash, addr, locations, referral_code, sub_active, sub_plan, sub_expires_at, wallet_balance, created_at FROM users ORDER BY created_at DESC'
  );
  const { rows: subRows } = await query(
    'SELECT s.id, s.user_id, s.plan, s.amount, s.status, s.started_at, s.expires_at, s.created_at, u.name, u.phone FROM subscriptions s JOIN users u ON u.id = s.user_id ORDER BY s.created_at DESC'
  );
  const { rows: samanRows } = await query(
    `SELECT id, token, user_id AS "userId", booking_id AS "bookingId", customer_name AS "priestName",
            phone, address, pooja_type AS "poojaType", items_json, notes, status, created_at AS "createdAt"
     FROM store_orders
     WHERE source = 'ayyagaru_saman'
     ORDER BY id DESC
     LIMIT 200`
  );
  const { rows: feedbackRows } = await query(
    `SELECT f.id, f.user_id AS "userId", f.category, f.rating, f.message, f.created_at AS "createdAt",
            u.name, u.username, u.phone, u.email
     FROM feedbacks f
     JOIN users u ON u.id = f.user_id
     ORDER BY f.id DESC
     LIMIT 200`
  );
  const { rows: storeOrderRows } = await query(
    `SELECT id, token, user_id AS "userId", booking_id AS "bookingId",
            customer_name AS "customerName", phone, address, pooja_type AS "poojaType",
            items_json, missing_items_json, total_amount AS "totalAmount",
            source, notes, status, payment_status AS "paymentStatus",
            payment_mode AS "paymentMode", payment_id AS "paymentId",
            delivery_lat AS "deliveryLat", delivery_lng AS "deliveryLng",
            created_at AS "createdAt"
     FROM store_orders
     ORDER BY id DESC
     LIMIT 200`
  );

  const latestPaidByUser = new Map();
  for (const s of subRows) {
    if (!latestPaidByUser.has(s.user_id)) {
      latestPaidByUser.set(s.user_id, s);
    }
  }

  const subscribed = [];
  const notSubscribed = [];
  let trialCount = 0;
  let expiredCount = 0;

  for (const u of userRows) {
    const info = getSubInfo(u);
    const latestPaid = latestPaidByUser.get(u.id);
    const base = {
      id: u.id,
      name: u.name,
      username: u.username,
      phone: u.phone,
      email: u.email || '',
      addr: u.addr || '',
      locations: u.locations || '',
      referralCode: u.referral_code || '',
      walletBalance: Number(u.wallet_balance || 0),
      hasPassword: Boolean(u.password_hash),
      plan: info.plan,
      expiresAt: info.expiresAt,
      createdAt: u.created_at,
    };

    if (info.isPaid) {
      subscribed.push({
        ...base,
        status: 'Paid Active',
        amount: latestPaid ? Number(latestPaid.amount) : YEARLY_PRICE,
        startedAt: latestPaid?.started_at || '',
      });
    } else {
      const statusLabel = info.isTrial ? '1-Month Trial' : 'Not Subscribed';
      if (info.isTrial) trialCount += 1;
      else expiredCount += 1;
      notSubscribed.push({
        ...base,
        status: statusLabel,
        isTrial: info.isTrial,
      });
    }
  }

  const payments = subRows.map((s) => ({
    id: s.id,
    userId: s.user_id,
    name: s.name,
    phone: s.phone,
    plan: s.plan,
    amount: Number(s.amount || 0),
    status: s.status,
    startedAt: s.started_at,
    expiresAt: s.expires_at,
    createdAt: s.created_at,
  }));

  const totalRevenue = payments.reduce((sum, p) => sum + p.amount, 0);

  const ayyagaruSamanOrders = samanRows.map((r) => {
    let items = [];
    try { items = JSON.parse(r.items_json || '[]'); } catch {}
    return {
      id: r.id,
      token: r.token,
      userId: r.userId,
      bookingId: r.bookingId,
      priestName: r.priestName,
      phone: r.phone,
      address: r.address,
      poojaType: r.poojaType,
      items,
      notes: r.notes || '',
      status: r.status || 'pending',
      createdAt: r.createdAt,
    };
  });

  const storeOrders = storeOrderRows.map((r) => {
    let items = [];
    let missingItems = [];
    try { items = JSON.parse(r.items_json || '[]'); } catch {}
    try { missingItems = JSON.parse(r.missing_items_json || '[]'); } catch {}
    return {
      id: r.id,
      token: r.token,
      userId: r.userId,
      bookingId: r.bookingId,
      customerName: r.customerName,
      phone: r.phone,
      address: r.address,
      poojaType: r.poojaType,
      items,
      missingItems,
      totalAmount: Number(r.totalAmount || 0),
      source: r.source || 'direct',
      notes: r.notes || '',
      status: r.status || 'pending',
      paymentStatus: r.paymentStatus || 'pending',
      paymentMode: r.paymentMode || 'UPI',
      paymentId: r.paymentId || '',
      deliveryLat: r.deliveryLat || '',
      deliveryLng: r.deliveryLng || '',
      createdAt: r.createdAt,
    };
  });

  res.json({
    summary: {
      totalUsers: userRows.length,
      subscribedCount: subscribed.length,
      notSubscribedCount: notSubscribed.length,
      trialCount,
      expiredCount,
      totalRevenue,
      totalPayments: payments.length,
      ayyagaruSamanCount: ayyagaruSamanOrders.length,
      feedbackCount: feedbackRows.length,
      storeOrdersCount: storeOrders.length,
    },
    subscribed,
    notSubscribed,
    payments,
    ayyagaruSamanOrders,
    feedbacks: feedbackRows,
    storeOrders,
  });
}));

router.patch('/super-admin/orders/:id/status', requireSuperAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || '').trim().toLowerCase();
  const allowed = ['pending', 'confirmed', 'packed', 'dispatched', 'delivered', 'cancelled'];
  if (!id || !allowed.includes(status)) {
    return res.status(400).json({ error: 'Invalid order id or status' });
  }
  const { rowCount } = await query('UPDATE store_orders SET status = $1 WHERE id = $2', [status, id]);
  if (!rowCount) return res.status(404).json({ error: 'Order not found' });
  res.json({ ok: true, id, status });
}));

router.patch('/super-admin/orders/:id/payment-status', requireSuperAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const paymentStatus = String(req.body?.paymentStatus || '').trim().toLowerCase();
  const allowed = ['pending', 'paid', 'failed'];
  if (!id || !allowed.includes(paymentStatus)) {
    return res.status(400).json({ error: 'Invalid order id or paymentStatus' });
  }
  const { rowCount } = await query('UPDATE store_orders SET payment_status = $1 WHERE id = $2', [paymentStatus, id]);
  if (!rowCount) return res.status(404).json({ error: 'Order not found' });
  res.json({ ok: true, id, paymentStatus });
}));

router.patch('/super-admin/orders/:id/items', requireSuperAdmin, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const missingItems = Array.isArray(req.body?.missingItems) ? req.body.missingItems : [];
  if (!id) return res.status(400).json({ error: 'Invalid order id' });
  const { rowCount } = await query(
    'UPDATE store_orders SET items_json = $1, missing_items_json = $2 WHERE id = $3',
    [JSON.stringify(items), JSON.stringify(missingItems), id]
  );
  if (!rowCount) return res.status(404).json({ error: 'Order not found' });
  res.json({ ok: true, id, items, missingItems });
}));

router.post('/feedback', asyncHandler(async (req, res) => {
  const uid = req.userId;
  const category = req.body?.category === 'suggestion' ? 'suggestion' : 'feedback';
  const ratingRaw = Number(req.body?.rating);
  const rating = Number.isFinite(ratingRaw) ? Math.min(5, Math.max(1, Math.round(ratingRaw))) : 5;
  const message = String(req.body?.message || '').trim();
  if (message.length < 3) {
    return res.status(400).json({ error: 'Please enter your feedback or suggestion' });
  }
  const { rows } = await query(
    'INSERT INTO feedbacks (user_id, category, rating, message) VALUES ($1, $2, $3, $4) RETURNING id, category, rating, message, created_at AS "createdAt"',
    [uid, category, rating, message]
  );
  res.status(201).json({ ok: true, feedback: rows[0] });
}));

router.post('/store/ayyagaru-saman', requireSubscription, asyncHandler(async (req, res) => {
  const uid = req.userId;
  const { rows: uRows } = await query('SELECT id, name, phone, addr FROM users WHERE id = $1', [uid]);
  const priest = uRows[0];
  if (!priest) return res.status(404).json({ error: 'User not found' });

  const deliveryAddress = String(req.body?.address || priest.addr || '').trim();
  if (!deliveryAddress) {
    return res.status(400).json({ error: 'Delivery address is required' });
  }
  const priestPhone = String(req.body?.phone || priest.phone || '').trim();
  const poojaType = String(req.body?.poojaType || 'Pooja Samagri').trim();
  const bookingId = req.body?.bookingId ? Number(req.body.bookingId) : null;
  const notes = String(req.body?.notes || '').trim();
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const token = `as_${crypto.randomBytes(5).toString('hex')}`;

  const { rows } = await query(
    `INSERT INTO store_orders (token, user_id, booking_id, customer_name, phone, address, pooja_type, items_json, source, notes, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ayyagaru_saman', $9, 'pending')
     RETURNING id, created_at AS "createdAt"`,
    [token, uid, bookingId, priest.name, priestPhone, deliveryAddress, poojaType, JSON.stringify(items), notes]
  );

  res.status(201).json({
    ok: true,
    order: {
      id: rows[0].id,
      token,
      priestName: priest.name,
      phone: priestPhone,
      address: deliveryAddress,
      poojaType,
      items,
      notes,
      status: 'pending',
      createdAt: rows[0].createdAt,
    },
  });
}));

router.post('/super-admin/reset-password', requireSuperAdmin, asyncHandler(async (req, res) => {
  const userId = Number(req.body?.userId);
  const newPassword = String(req.body?.newPassword || '');
  if (!userId || newPassword.length < 6) {
    return res.status(400).json({ error: 'Valid userId and password (min 6 chars) required' });
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  const { rowCount } = await query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, userId]);
  if (!rowCount) return res.status(404).json({ error: 'User not found' });
  res.json({ ok: true });
}));

module.exports = router;
