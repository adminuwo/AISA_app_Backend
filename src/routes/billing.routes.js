import crypto from 'crypto';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { env } from '../config/env.js';
import {
  PLANS,
  VOICE_TOPUP_ADDON,
  getPlanConfig,
  getPublicPlanCatalog,
} from '../config/plans.js';
import User from '../models/User.js';
import Payment from '../models/Payment.js';
import { verifyToken, optionalVerifyToken } from '../middleware/auth.js';
import { getEffectiveUsage, getIstMonthKey } from '../services/usage.service.js';
import { sendPaymentReceiptEmail } from '../services/email.service.js';
import { escapeHtml } from '../utils/helpers.js';

const router = Router();

function isRazorpayConfigured() {
  return Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

function timingSafeEqualHex(a, b) {
  const s1 = String(a || '').trim().toLowerCase();
  const s2 = String(b || '').trim().toLowerCase();
  if (!s1 || s1.length !== s2.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(s1, 'utf8'), Buffer.from(s2, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Server-side pricing authority — never trust any amount from client payloads.
 */
function resolveOrderItem(planIdRaw, billingCycleRaw) {
  const id = String(planIdRaw || '').trim().toLowerCase();
  if (id === VOICE_TOPUP_ADDON.id || id === 'voice_topup') {
    return {
      planId: VOICE_TOPUP_ADDON.id,
      itemType: 'voice_topup',
      billingCycle: 'one_time',
      amountInr: VOICE_TOPUP_ADDON.priceInr,
      amountPaise: VOICE_TOPUP_ADDON.priceInr * 100,
      durationDays: 0,
      name: VOICE_TOPUP_ADDON.name,
      description: VOICE_TOPUP_ADDON.description,
    };
  }

  if (id !== 'plus' && id !== 'pro') return null;
  const plan = PLANS[id];
  const cycle = String(billingCycleRaw || 'monthly').trim().toLowerCase() === 'yearly' ? 'yearly' : 'monthly';
  const amountInr = cycle === 'yearly' ? plan.yearlyPriceInr : plan.monthlyPriceInr;
  const durationDays = cycle === 'yearly' ? 365 : 30;
  return {
    planId: plan.id,
    itemType: 'plan',
    billingCycle: cycle,
    amountInr,
    amountPaise: amountInr * 100,
    durationDays,
    name: `${plan.name} (${cycle === 'yearly' ? 'Yearly' : 'Monthly'})`,
    description:
      cycle === 'yearly'
        ? `${plan.name} — 365 Days Access (Save 16%)`
        : `${plan.name} — 30 Days Access`,
  };
}

function signCheckoutBridgeToken({ orderId, userId }) {
  return jwt.sign(
    { purpose: 'razorpay_checkout', orderId, userId: String(userId) },
    env.JWT_SECRET,
    { expiresIn: '20m' }
  );
}

function getPublicApiBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  if (host) return `${proto}://${host}`;
  return env.BACKEND_URL || `http://localhost:${env.PORT}`;
}

/**
 * Idempotently marks a Razorpay order as paid and activates the user's plan or voice top-up.
 * Safe to invoke from both POST /verify and POST /webhook concurrently.
 */
export async function fulfillPaidOrder({ orderId, paymentId, signature = '' }) {
  const now = new Date();
  const payment = await Payment.findOneAndUpdate(
    { razorpayOrderId: orderId, status: { $ne: 'paid' } },
    {
      $set: {
        status: 'paid',
        razorpayPaymentId: paymentId,
        razorpaySignature: signature || '',
        paidAt: now,
      },
    },
    { new: true }
  );

  if (!payment) {
    const existing = await Payment.findOne({ razorpayOrderId: orderId });
    if (!existing) return { notFound: true };
    const user = await User.findById(existing.userId).select('-password');
    return { alreadyPaid: true, payment: existing, user };
  }

  const user = await User.findById(payment.userId);
  if (!user) return { notFound: true };

  let newExpiresAt = null;

  if (payment.itemType === 'voice_topup') {
    await User.updateOne(
      { _id: user._id },
      { $inc: { 'usage.bonusVoiceSeconds': VOICE_TOPUP_ADDON.bonusSeconds } }
    );
  } else {
    const durationDays = payment.billingCycle === 'yearly' ? 365 : 30;
    const existingExp = user.subscription?.expiresAt ? new Date(user.subscription.expiresAt) : null;
    const isSameActivePlan =
      user.plan === payment.planId &&
      existingExp &&
      Number.isFinite(existingExp.getTime()) &&
      existingExp.getTime() > now.getTime();

    const baseDate = isSameActivePlan ? existingExp : now;
    newExpiresAt = new Date(baseDate.getTime() + durationDays * 24 * 60 * 60 * 1000);

    const isUpgradeChange = user.plan !== payment.planId;
    const updateSet = {
      plan: payment.planId,
      'subscription.billingCycle': payment.billingCycle,
      'subscription.status': 'active',
      'subscription.startedAt': isSameActivePlan ? user.subscription?.startedAt || now : now,
      'subscription.expiresAt': newExpiresAt,
      'subscription.lastOrderId': orderId,
      'subscription.lastPaymentId': paymentId,
    };

    // Give freshly upgraded users their full new monthly upload & voice allowance right away
    if (isUpgradeChange) {
      updateSet['usage.monthlyUploadCount'] = 0;
      updateSet['usage.monthlyVoiceSecondsUsed'] = 0;
      updateSet['usage.monthlyResetKey'] = getIstMonthKey(now);
    }

    await User.updateOne({ _id: user._id }, { $set: updateSet });
    payment.expiresAt = newExpiresAt;
    await payment.save().catch(() => {});
  }

  const freshUser = await User.findById(user._id).select('-password');
  const itemName =
    payment.itemType === 'voice_topup'
      ? VOICE_TOPUP_ADDON.name
      : `${getPlanConfig(payment.planId).name} (${payment.billingCycle === 'yearly' ? 'Yearly' : 'Monthly'})`;

  void sendPaymentReceiptEmail(user.email, user.name, {
    itemName,
    amountInr: Math.round(payment.amountPaise / 100),
    billingCycle: payment.billingCycle,
    paymentId,
    expiresAt: newExpiresAt,
  }).catch(() => {});

  return { alreadyPaid: false, payment, user: freshUser };
}

/**
 * Idempotently revokes benefits when a paid order/payment is refunded via Razorpay.
 */
export async function revokeRefundedPayment({ paymentId = '', orderId = '', refundId = '' }) {
  const matchOr = [];
  if (paymentId) matchOr.push({ razorpayPaymentId: paymentId });
  if (orderId) matchOr.push({ razorpayOrderId: orderId });
  if (!matchOr.length) return { notFound: true };

  const now = new Date();
  const payment = await Payment.findOneAndUpdate(
    { status: 'paid', $or: matchOr },
    {
      $set: {
        status: 'refunded',
        razorpayRefundId: refundId || '',
        refundedAt: now,
      },
    },
    { new: true }
  );

  if (!payment) {
    return { alreadyHandled: true };
  }

  const user = await User.findById(payment.userId);
  if (user) {
    if (payment.itemType === 'voice_topup') {
      const nextBonus = Math.max(
        0,
        (Number(user.usage?.bonusVoiceSeconds) || 0) - VOICE_TOPUP_ADDON.bonusSeconds
      );
      await User.updateOne(
        { _id: user._id },
        { $set: { 'usage.bonusVoiceSeconds': nextBonus } }
      );
    } else if (
      user.subscription?.lastOrderId === payment.razorpayOrderId ||
      (payment.razorpayPaymentId && user.subscription?.lastPaymentId === payment.razorpayPaymentId)
    ) {
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            plan: 'free',
            'subscription.status': 'refunded',
            'subscription.expiresAt': now,
          },
        }
      );
    }
  }

  return { alreadyHandled: false, payment };
}

/* GET /api/billing/plans — Public catalog + current user's usage & plan if logged in */
router.get('/plans', optionalVerifyToken, async (req, res) => {
  try {
    const current = req.user ? getEffectiveUsage(req.user) : null;
    return res.json({
      currency: 'INR',
      razorpayConfigured: isRazorpayConfigured(),
      razorpayKeyId: env.RAZORPAY_KEY_ID || '',
      plans: getPublicPlanCatalog(),
      voiceTopup: VOICE_TOPUP_ADDON,
      current,
    });
  } catch (err) {
    console.error('[billing.plans]', err);
    return res.status(500).json({ error: 'Failed to load plans', message: 'Failed to load plans' });
  }
});

/* GET /api/billing/usage — Authenticated user's live plan + quota usage */
router.get('/usage', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    if (!user) return res.status(404).json({ error: 'User not found' });
    return res.json(getEffectiveUsage(user));
  } catch (err) {
    console.error('[billing.usage]', err);
    return res.status(500).json({ error: 'Failed to load usage' });
  }
});

/* GET /api/billing/history — Authenticated user's payment history */
router.get('/history', verifyToken, async (req, res) => {
  try {
    const payments = await Payment.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();
    return res.json({
      payments: payments.map((p) => ({
        id: String(p._id),
        invoiceNumber: p.invoiceNumber || '',
        itemName:
          p.notes?.itemName ||
          (p.itemType === 'voice_topup'
            ? VOICE_TOPUP_ADDON.name
            : getPlanConfig(p.planId).name),
        planId: p.planId,
        itemType: p.itemType,
        billingCycle: p.billingCycle,
        amountInr: Math.round((p.amountPaise || 0) / 100),
        currency: p.currency || 'INR',
        razorpayOrderId: p.razorpayOrderId,
        razorpayPaymentId: p.razorpayPaymentId,
        status: p.status,
        paidAt: p.paidAt,
        expiresAt: p.expiresAt,
        refundedAt: p.refundedAt || null,
        createdAt: p.createdAt,
      })),
    });
  } catch (err) {
    console.error('[billing.history]', err);
    return res.status(500).json({ error: 'Failed to load payment history' });
  }
});

/* POST /api/billing/create-order  { planId: 'plus'|'pro'|'voice_topup_30', billingCycle?: 'monthly'|'yearly' } */
router.post('/create-order', verifyToken, async (req, res) => {
  try {
    if (!isRazorpayConfigured()) {
      return res.status(503).json({
        code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        error: 'Razorpay payment gateway is not configured on the server yet.',
        message: 'Razorpay payment gateway is not configured on the server yet.',
      });
    }

    const item = resolveOrderItem(req.body?.planId, req.body?.billingCycle);
    if (!item) {
      return res.status(400).json({
        error: 'Invalid planId. Choose "plus", "pro", or "voice_topup_30".',
        message: 'Invalid planId. Choose "plus", "pro", or "voice_topup_30".',
      });
    }

    const receipt = `aisa_${String(req.user.id).slice(-8)}_${Date.now().toString(36)}`;
    const authHeader = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');

    const { data: order } = await axios.post(
      'https://api.razorpay.com/v1/orders',
      {
        amount: item.amountPaise,
        currency: 'INR',
        receipt,
        notes: {
          userId: String(req.user.id),
          email: req.user.email || '',
          planId: item.planId,
          itemType: item.itemType,
          billingCycle: item.billingCycle,
        },
      },
      {
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );

    await Payment.create({
      userId: req.user.id,
      planId: item.planId,
      itemType: item.itemType,
      billingCycle: item.billingCycle,
      amountPaise: item.amountPaise,
      currency: order.currency || 'INR',
      razorpayOrderId: order.id,
      status: 'created',
      notes: { receipt, itemName: item.name },
    });

    const checkoutToken = signCheckoutBridgeToken({ orderId: order.id, userId: req.user.id });
    const checkoutUrl = `${getPublicApiBaseUrl(req)}/api/billing/checkout/${encodeURIComponent(
      order.id
    )}?token=${encodeURIComponent(checkoutToken)}`;

    return res.json({
      keyId: env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amount: item.amountPaise,
      amountInr: item.amountInr,
      currency: order.currency || 'INR',
      planId: item.planId,
      itemType: item.itemType,
      billingCycle: item.billingCycle,
      name: 'AISA™',
      description: item.description,
      prefill: {
        name: req.user.name || '',
        email: req.user.email || '',
      },
      checkoutUrl,
    });
  } catch (err) {
    const rzpMsg = err?.response?.data?.error?.description || err?.message || 'Failed to create order';
    console.error('[billing.create-order]', rzpMsg);
    return res.status(502).json({ error: rzpMsg, message: rzpMsg });
  }
});

/* Shared HMAC-SHA256 verification helper */
async function verifyAndFulfill({ orderId, paymentId, signature, expectedUserId }) {
  if (!env.RAZORPAY_KEY_SECRET) {
    return { status: 503, body: { error: 'Payment gateway secret is not configured' } };
  }
  if (!orderId || !paymentId || !signature) {
    return { status: 400, body: { error: 'Missing razorpay_order_id, razorpay_payment_id, or razorpay_signature' } };
  }

  const paymentDoc = await Payment.findOne({ razorpayOrderId: orderId });
  if (!paymentDoc) {
    return { status: 404, body: { error: 'Payment order not found' } };
  }
  if (expectedUserId && String(paymentDoc.userId) !== String(expectedUserId)) {
    return { status: 403, body: { error: 'This payment order does not belong to your account' } };
  }

  const expectedSig = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (!timingSafeEqualHex(expectedSig, signature)) {
    await Payment.updateOne(
      { razorpayOrderId: orderId, status: 'created' },
      { $set: { status: 'failed' } }
    ).catch(() => {});
    return { status: 400, body: { error: 'Invalid Razorpay payment signature', code: 'INVALID_SIGNATURE' } };
  }

  const result = await fulfillPaidOrder({ orderId, paymentId, signature });
  if (result.notFound) {
    return { status: 404, body: { error: 'Order or user not found' } };
  }

  const usageSummary = getEffectiveUsage(result.user);
  return {
    status: 200,
    body: {
      success: true,
      alreadyPaid: Boolean(result.alreadyPaid),
      plan: usageSummary.planId,
      subscription: result.user.subscription,
      usageSummary,
      paymentId,
      orderId,
    },
  };
}

/* POST /api/billing/verify — Authenticated verification called by Web Checkout */
router.post('/verify', verifyToken, async (req, res) => {
  try {
    const orderId = String(req.body?.razorpay_order_id || req.body?.orderId || '').trim();
    const paymentId = String(req.body?.razorpay_payment_id || req.body?.paymentId || '').trim();
    const signature = String(req.body?.razorpay_signature || req.body?.signature || '').trim();

    const out = await verifyAndFulfill({
      orderId,
      paymentId,
      signature,
      expectedUserId: req.user.id,
    });
    return res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[billing.verify]', err);
    return res.status(500).json({ error: 'Payment verification failed', message: 'Payment verification failed' });
  }
});

/* POST /api/billing/checkout-verify — Scoped-token verification called by Mobile WebBrowser Checkout page */
router.post('/checkout-verify', async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token) return res.status(401).json({ error: 'Missing checkout token' });
    let decoded;
    try {
      decoded = jwt.verify(token, env.JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Checkout session expired. Please try again.' });
    }
    if (decoded?.purpose !== 'razorpay_checkout') {
      return res.status(401).json({ error: 'Invalid checkout session token' });
    }

    const orderId = String(req.body?.razorpay_order_id || '').trim();
    const paymentId = String(req.body?.razorpay_payment_id || '').trim();
    const signature = String(req.body?.razorpay_signature || '').trim();
    if (orderId !== decoded.orderId) {
      return res.status(403).json({ error: 'Order mismatch for checkout session' });
    }

    const out = await verifyAndFulfill({
      orderId,
      paymentId,
      signature,
      expectedUserId: decoded.userId,
    });
    return res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[billing.checkout-verify]', err);
    return res.status(500).json({ error: 'Verification failed' });
  }
});

/* POST /api/billing/webhook — Server-to-server Razorpay webhook (catches UPI drops/closed tabs) */
router.post('/webhook', async (req, res) => {
  try {
    if (!env.RAZORPAY_WEBHOOK_SECRET) {
      return res.status(503).json({ error: 'RAZORPAY_WEBHOOK_SECRET is not configured' });
    }

    const receivedSig = String(req.headers['x-razorpay-signature'] || '').trim();
    const rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body || {});
    const expectedSig = crypto
      .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('hex');

    if (!timingSafeEqualHex(expectedSig, receivedSig)) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const event = String(req.body?.event || '');
    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderEntity = req.body?.payload?.order?.entity;
    const refundEntity = req.body?.payload?.refund?.entity;
    const orderId = paymentEntity?.order_id || orderEntity?.id;
    const paymentId = paymentEntity?.id || '';

    if ((event === 'payment.captured' || event === 'order.paid') && orderId && paymentId) {
      await fulfillPaidOrder({ orderId, paymentId, signature: 'webhook_verified' });
    } else if (event === 'payment.failed' && orderId) {
      await Payment.updateOne(
        { razorpayOrderId: orderId, status: 'created' },
        {
          $set: {
            status: 'failed',
            ...(paymentId ? { razorpayPaymentId: paymentId } : {}),
          },
        }
      );
    } else if (event === 'refund.processed' || event === 'refund.created') {
      const refundId = refundEntity?.id || '';
      const refundPaymentId = refundEntity?.payment_id || paymentId || '';
      await revokeRefundedPayment({ paymentId: refundPaymentId, orderId, refundId });
    }

    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('[billing.webhook]', err);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
});

/* GET /api/billing/checkout/:orderId?token=... — Mobile WebBrowser Razorpay Checkout Bridge */
router.get('/checkout/:orderId', async (req, res) => {
  try {
    const token = String(req.query.token || '').trim();
    const orderId = String(req.params.orderId || '').trim();
    if (!token || !orderId || !isRazorpayConfigured()) {
      return res.status(400).send('<h2>Invalid or expired checkout link. Please return to the AISA™ app.</h2>');
    }

    let decoded;
    try {
      decoded = jwt.verify(token, env.JWT_SECRET);
    } catch {
      return res.status(401).send('<h2>Checkout session expired. Please close this window and try again in AISA™.</h2>');
    }

    if (decoded?.purpose !== 'razorpay_checkout' || decoded.orderId !== orderId) {
      return res.status(403).send('<h2>Invalid checkout session.</h2>');
    }

    const [payment, user] = await Promise.all([
      Payment.findOne({ razorpayOrderId: orderId, userId: decoded.userId }).lean(),
      User.findById(decoded.userId).select('name email').lean(),
    ]);
    if (!payment || !user) {
      return res.status(404).send('<h2>Order not found.</h2>');
    }

    const itemName = payment.notes?.itemName || `AISA™ ${payment.planId}`;
    const amountInr = Math.round((payment.amountPaise || 0) / 100);
    const payload = JSON.stringify({
      key: env.RAZORPAY_KEY_ID,
      amount: payment.amountPaise,
      currency: payment.currency || 'INR',
      orderId,
      name: 'AISA™',
      description: itemName,
      prefill: { name: user.name || '', email: user.email || '' },
      token,
      planId: payment.planId,
    }).replace(/</g, '\\u003c');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>AISA™ Secure Checkout</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:linear-gradient(180deg,#f5f3ff,#eef2ff);color:#0f172a;padding:20px;box-sizing:border-box}
    .card{width:100%;max-width:400px;background:#fff;border-radius:20px;padding:28px 24px;box-shadow:0 16px 40px rgba(79,70,229,.12);text-align:center}
    .badge{display:inline-block;padding:4px 12px;border-radius:999px;background:#eef2ff;color:#4f46e5;font-size:12px;font-weight:700;margin-bottom:10px}
    h1{margin:0 0 6px;font-size:20px}
    p{margin:0 0 18px;font-size:14px;color:#475569;line-height:1.5}
    .price{font-size:32px;font-weight:800;color:#4f46e5;margin:8px 0 18px}
    .btn{display:inline-block;width:100%;box-sizing:border-box;padding:13px 18px;border:none;border-radius:12px;background:#4f46e5;color:#fff;font-size:15px;font-weight:700;cursor:pointer;text-decoration:none}
    .btn.secondary{background:#f1f5f9;color:#334155;margin-top:10px}
    .ok{color:#059669;font-weight:700}
    .err{color:#dc2626;font-weight:600}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">AISA™ Secure Payment</div>
    <h1>${escapeHtml(itemName)}</h1>
    <div class="price">₹${escapeHtml(String(amountInr))}</div>
    <p id="status">Opening Razorpay checkout...</p>
    <button id="payBtn" class="btn" onclick="openCheckout()">Pay Now with UPI / Card</button>
    <a id="returnBtn" class="btn secondary" href="aimall://plans" style="display:none">Return to AISA™ App</a>
  </div>
  <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
  <script>
    const cfg = ${payload};
    const statusEl = document.getElementById('status');
    const payBtn = document.getElementById('payBtn');
    const returnBtn = document.getElementById('returnBtn');

    function showSuccess() {
      statusEl.className = 'ok';
      statusEl.textContent = 'Payment confirmed! Your AISA™ upgrade is active. You can return to the app now.';
      payBtn.style.display = 'none';
      returnBtn.href = 'aimall://plans?payment=success&plan=' + encodeURIComponent(cfg.planId);
      returnBtn.style.display = 'inline-block';
      setTimeout(function () { window.location.href = returnBtn.href; }, 900);
    }

    function openCheckout() {
      if (typeof Razorpay === 'undefined') {
        statusEl.className = 'err';
        statusEl.textContent = 'Could not load Razorpay checkout. Check your internet connection and tap Pay Now.';
        return;
      }
      statusEl.className = '';
      statusEl.textContent = 'Complete payment in Razorpay...';
      const rzp = new Razorpay({
        key: cfg.key,
        amount: cfg.amount,
        currency: cfg.currency,
        name: cfg.name,
        description: cfg.description,
        order_id: cfg.orderId,
        prefill: cfg.prefill,
        theme: { color: '#5555ff' },
        handler: async function (response) {
          statusEl.textContent = 'Verifying your payment...';
          try {
            const resp = await fetch('/api/billing/checkout-verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                token: cfg.token,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              }),
            });
            const data = await resp.json();
            if (!resp.ok || !data.success) throw new Error(data.error || 'Verification failed');
            showSuccess();
          } catch (e) {
            statusEl.className = 'err';
            statusEl.textContent = e.message || 'Verification failed. Your payment will sync automatically.';
            returnBtn.style.display = 'inline-block';
          }
        },
        modal: {
          ondismiss: function () {
            statusEl.textContent = 'Payment cancelled. Tap Pay Now to retry or close this window.';
            returnBtn.href = 'aimall://plans?payment=cancelled';
            returnBtn.style.display = 'inline-block';
          },
        },
      });
      rzp.open();
    }

    window.addEventListener('load', function () { setTimeout(openCheckout, 250); });
  </script>
</body>
</html>`);
  } catch (err) {
    console.error('[billing.checkout-page]', err);
    return res.status(500).send('<h2>Unable to load checkout page.</h2>');
  }
});

export default router;
