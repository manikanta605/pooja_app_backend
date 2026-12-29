const express = require('express');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { query, runTx } = require('../db.postgres');
const { signToken } = require('../middleware/auth');
const { sendPasswordResetEmail } = require('../mailer');
const { sendWhatsAppOtp } = require('../whatsapp');

const router = express.Router();

const DEFAULT_PUJA_TYPES = [
  'గణపతి వ్రతం',
  'శ్రీ సత్యనారాయణ స్వామి వ్రతం',
  'వరలక్ష్మీ వ్రతం',
  'లక్ష్మీ పూజ',
  'రుద్రాభిషేకం',
  'గణపతి హోమం',
  'నవగ్రహ పూజ',
  'నవగ్రహ హోమం',
  'వాస్తు శాంతి',
  'గృహ ప్రవేశం',
  'ఆయుష్య హోమం',
  'సుదర్శన హోమం',
  'చండీ హోమం',
  'మహా మృత్యుంజయ హోమం',
  'నాగ పూజ',
  'రాహు కేతు పూజ',
  'శని శాంతి పూజ',
  'సరస్వతీ పూజ',
  'దుర్గ పూజ',
  'దేవత కళ్యాణం',
];

function sanitizeUser(u) {
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    phone: u.phone,
    email: u.email || '',
    addr: u.addr || '',
    locations: u.locations || '',
    notify: Boolean(u.notify),
    lang: u.lang === 'en' ? 'en' : 'te',
    referralCode: u.referral_code || '',
    walletBalance: Number(u.wallet_balance || 0),
  };
}

router.post('/send-otp', async (req, res, next) => {
  try {
    const phone = String(req.body?.phone || '').trim();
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
    const { rows: existingRows } = await query('SELECT id FROM users WHERE phone = $1', [phone]);
    const existing = existingRows[0];
    const allowDevOtp = process.env.ALLOW_DEV_OTP !== 'false';
    if (!sent && !allowDevOtp) {
      return res.status(503).json({ error: 'WhatsApp OTP service is not configured' });
    }

    res.json({
      ok: true,
      exists: Boolean(existing),
      whatsappSent: sent,
      provider,
      ...(!sent && allowDevOtp ? { devOtp: code } : {}),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/verify-otp', async (req, res, next) => {
  try {
    const phone = String(req.body?.phone || '').trim();
    const otp = String(req.body?.otp || '').trim();
    const { rows: otpRows } = await query('SELECT code, expires_at FROM otps WHERE phone = $1', [phone]);
    const row = otpRows[0];
    if (!row || row.code !== otp || Number(row.expires_at) < Date.now()) {
      return res.status(400).json({ error: 'Incorrect or expired OTP' });
    }

    const { rows: userRows } = await query('SELECT * FROM users WHERE phone = $1', [phone]);
    const user = userRows[0];
    if (!user) {
      return res.json({ ok: true, needsRegistration: true });
    }

    await query('DELETE FROM otps WHERE phone = $1', [phone]);
    const token = signToken(user.id);
    res.json({ ok: true, token, user: sanitizeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/register', async (req, res, next) => {
  try {
    const phone = String(req.body?.phone || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const otp = req.body?.otp !== undefined ? String(req.body.otp).trim() : null;
    const name = String(req.body?.name || '').trim();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const referralCode = String(req.body?.referralCode || '').trim().toUpperCase();

    if (otp !== null) {
      const { rows: otpRows } = await query('SELECT code, expires_at FROM otps WHERE phone = $1', [phone]);
      const row = otpRows[0];
      if (!row || row.code !== otp || Number(row.expires_at) < Date.now()) {
        return res.status(400).json({ error: 'OTP expired or invalid' });
      }
    }
    if (!/^[6-9]\d{9}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (name.length < 2) return res.status(400).json({ error: 'Enter your full name' });
    if (!/^[a-z0-9_]{4,20}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 4-20 chars (a-z, 0-9, _)' });
    }
    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      return res.status(400).json({ error: 'Password must be 8+ chars with a letter and number' });
    }

    const { rows: dupRows } = await query(
      'SELECT id FROM users WHERE phone = $1 OR username = $2 OR email = $3',
      [phone, username, email]
    );
    if (dupRows[0]) {
      return res.status(409).json({ error: 'Phone, email, or username already registered' });
    }

    let referredBy = null;
    if (referralCode) {
      const { rows: refRows } = await query('SELECT id FROM users WHERE UPPER(referral_code) = $1', [referralCode]);
      if (!refRows[0]) {
        return res.status(400).json({ error: 'Invalid referral code' });
      }
      referredBy = Number(refRows[0].id);
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const trialExpires = new Date();
    trialExpires.setDate(trialExpires.getDate() + 30);
    const newReferralCode = 'PD' + crypto.randomBytes(3).toString('hex').toUpperCase();

    const userId = await runTx(async (client) => {
      const ins = await client.query(
        `INSERT INTO users (phone, email, username, password_hash, name, sub_active, sub_plan, sub_expires_at, referral_code, referred_by)
         VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9) RETURNING id`,
        [phone, email, username, passwordHash, name, 'trial_1m', trialExpires.toISOString(), newReferralCode, referredBy]
      );
      const uid = Number(ins.rows[0].id);
      for (const tp of DEFAULT_PUJA_TYPES) {
        await client.query(
          'INSERT INTO puja_types (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id, name) DO NOTHING',
          [uid, tp]
        );
      }
      if (otp !== null) await client.query('DELETE FROM otps WHERE phone = $1', [phone]);
      return uid;
    });

    const { rows: userRows } = await query('SELECT * FROM users WHERE id = $1', [userId]);
    res.status(201).json({ ok: true, token: signToken(userId), user: sanitizeUser(userRows[0]) });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const identifier = String(req.body?.identifier || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const { rows } = await query(
      'SELECT * FROM users WHERE phone = $1 OR username = $2 OR email = $3',
      [identifier, identifier, identifier]
    );
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    res.json({ ok: true, token: signToken(user.id), user: sanitizeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/forgot-password', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address' });
    }
    const { rows } = await query('SELECT id, name, email FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (!user) {
      return res.status(404).json({ error: 'No account found with this email' });
    }

    const code = String(crypto.randomInt(100000, 999999));
    const expiresAt = Date.now() + 10 * 60 * 1000;
    await query(
      `INSERT INTO password_resets (email, code, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET code = EXCLUDED.code, expires_at = EXCLUDED.expires_at`,
      [email, code, expiresAt]
    );

    const { sent } = await sendPasswordResetEmail(email, user.name, code);
    const allowDev = process.env.ALLOW_DEV_OTP !== 'false';
    if (!sent && !allowDev) {
      return res.status(503).json({ error: 'Email service is not configured' });
    }

    res.json({
      ok: true,
      emailSent: sent,
      ...(!sent && allowDev ? { devCode: code } : {}),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/reset-password', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '');

    const { rows } = await query('SELECT code, expires_at FROM password_resets WHERE email = $1', [email]);
    const row = rows[0];
    if (!row || row.code !== code || Number(row.expires_at) < Date.now()) {
      return res.status(400).json({ error: 'Invalid or expired reset code' });
    }
    if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
      return res.status(400).json({ error: 'Password must be 8+ chars with a letter and number' });
    }

    const hash = await bcrypt.hash(newPassword, 10);
    await query('UPDATE users SET password_hash = $1 WHERE email = $2', [hash, email]);
    await query('DELETE FROM password_resets WHERE email = $1', [email]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
