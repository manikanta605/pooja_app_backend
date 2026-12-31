const express = require('express');
const crypto = require('node:crypto');
const Razorpay = require('razorpay');

const router = express.Router();

function getRazorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!keyId || !keySecret) {
    return null;
  }
  return { client: new Razorpay({ key_id: keyId, key_secret: keySecret }), keyId, keySecret };
}

router.post('/create-order', async (req, res) => {
  const amount = Math.round(Number(req.body?.amount));
  const currency = String(req.body?.currency || 'INR').trim().toUpperCase();
  const receipt = String(req.body?.receipt || `rcpt_${Date.now()}`).slice(0, 40);

  if (!Number.isFinite(amount) || amount < 100) {
    return res.status(400).json({ error: 'Minimum amount is 100 paise (₹1)' });
  }

  const rzp = getRazorpayClient();
  if (!rzp) {
    return res.status(401).json({ error: 'Razorpay credentials are not configured' });
  }

  try {
    const order = await rzp.client.orders.create({
      amount,
      currency,
      receipt,
    });
    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: rzp.keyId,
    });
  } catch (err) {
    const statusCode = err?.statusCode === 401 ? 401 : 500;
    const message = err?.error?.description || err?.message || 'Failed to create Razorpay order';
    res.status(statusCode).json({ error: message });
  }
});

router.post('/verify-payment', (req, res) => {
  const razorpay_order_id = String(req.body?.razorpay_order_id || '').trim();
  const razorpay_payment_id = String(req.body?.razorpay_payment_id || '').trim();
  const razorpay_signature = String(req.body?.razorpay_signature || '').trim();

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Missing razorpay_order_id, razorpay_payment_id, or razorpay_signature' });
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!keySecret) {
    return res.status(401).json({ error: 'Razorpay secret is not configured' });
  }

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const sigBuf = Buffer.from(razorpay_signature, 'utf8');
  const valid =
    expectedBuf.length === sigBuf.length && crypto.timingSafeEqual(expectedBuf, sigBuf);

  if (!valid) {
    return res.status(400).json({ ok: false, verified: false, error: 'Invalid payment signature' });
  }

  res.json({
    ok: true,
    verified: true,
    order_id: razorpay_order_id,
    payment_id: razorpay_payment_id,
  });
});

module.exports = router;
