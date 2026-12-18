import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { Router } from 'express';
import { env } from '../config/env.js';
import {
  APPLE_IAP_PRODUCTS,
  GST_PERCENT,
  PLANS,
  VOICE_TOPUP_ADDON,
  computeGstPricing,
  getPlanConfig,
  getPublicPlanCatalog,
} from '../config/plans.js';
import User from '../models/User.js';
import Payment from '../models/Payment.js';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent.js';
import { verifyToken, optionalVerifyToken } from '../middleware/auth.js';
import { getEffectiveUsage, getIstMonthKey } from '../services/usage.service.js';
import { sendPaymentReceiptEmail } from '../services/email.service.js';
import { sendPaymentToUnifiedDashboard } from '../services/unifiedSyncService.js';
import { escapeHtml } from '../utils/helpers.js';

const router = Router();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AISA_LOGO_PATH = path.resolve(__dirname, '../../assets/aisa-logo.png');

const formatInrText = (val) => {
  const num = Number(val) || 0;
  return Number.isInteger(num) ? num.toLocaleString('en-IN') : num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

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
    const pricing = computeGstPricing(VOICE_TOPUP_ADDON.priceInr);
    return {
      planId: VOICE_TOPUP_ADDON.id,
      itemType: 'voice_topup',
      billingCycle: 'one_time',
      baseInr: pricing.baseInr,
      basePaise: pricing.basePaise,
      gstInr: pricing.gstInr,
      gstPaise: pricing.gstPaise,
      gstPercent: pricing.gstPercent,
      amountInr: pricing.totalInr,
      amountPaise: pricing.totalPaise,
      durationDays: 0,
      name: VOICE_TOPUP_ADDON.name,
      description: `${VOICE_TOPUP_ADDON.name} (incl. 18% GST)`,
    };
  }

  if (id !== 'plus' && id !== 'pro') return null;
  const plan = PLANS[id];
  const cycle = String(billingCycleRaw || 'monthly').trim().toLowerCase() === 'yearly' ? 'yearly' : 'monthly';
  const baseInr = cycle === 'yearly' ? plan.yearlyPriceInr : plan.monthlyPriceInr;
  const pricing = computeGstPricing(baseInr);
  const durationDays = cycle === 'yearly' ? 365 : 30;
  return {
    planId: plan.id,
    itemType: 'plan',
    billingCycle: cycle,
    baseInr: pricing.baseInr,
    basePaise: pricing.basePaise,
    gstInr: pricing.gstInr,
    gstPaise: pricing.gstPaise,
    gstPercent: pricing.gstPercent,
    amountInr: pricing.totalInr,
    amountPaise: pricing.totalPaise,
    durationDays,
    name: `${plan.name} (${cycle === 'yearly' ? 'Yearly' : 'Monthly'})`,
    description:
      cycle === 'yearly'
        ? `${plan.name} — 365 Days Access (incl. 18% GST)`
        : `${plan.name} — 30 Days Access (incl. 18% GST)`,
  };
}

function signCheckoutBridgeToken({ orderId, userId }) {
  return jwt.sign(
    { purpose: 'razorpay_checkout', orderId, userId: String(userId) },
    env.JWT_SECRET,
    { expiresIn: '20m' }
  );
}

function getPublicLogoUrl(apiBase) {
  const isPrivateHost = /^https?:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.)/i.test(apiBase || '');
  if (isPrivateHost) {
    return 'https://api.aisa24.com/api/billing/logo';
  }
  return `${apiBase}/api/billing/logo`;
}
function getPublicApiBaseUrl(req) {
  // Always prefer configured PUBLIC_BASE_URL to prevent Host / X-Forwarded-Host header injection
  if (env.PUBLIC_BASE_URL) return env.PUBLIC_BASE_URL;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const host = String(req.get('host') || '').split(',')[0].trim();
  if (host) return `${proto}://${host}`;
  return `http://localhost:${env.PORT}`;
}

async function fetchRazorpayPayment(paymentId) {
  const authHeader = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const { data } = await axios.get(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
    {
      headers: { Authorization: `Basic ${authHeader}` },
      timeout: 12000,
    }
  );
  return data;
}

/**
 * Idempotently marks a Razorpay order as paid and activates the user's plan or voice top-up.
 * Safe to invoke from both POST /verify and POST /webhook concurrently.
 */
export async function fulfillPaidOrder({ orderId, paymentId, signature = '' }) {
  const now = new Date();
  // SECURITY: Only transition 'created' or 'failed' -> 'paid'. NEVER re-activate a 'refunded' order!
  const payment = await Payment.findOneAndUpdate(
    { razorpayOrderId: orderId, status: { $in: ['created', 'failed'] } },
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
    if (existing.status === 'refunded') return { refunded: true, payment: existing };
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
    invoiceNumber: payment.invoiceNumber || '',
    baseAmountInr: payment.baseAmountPaise ? Number((payment.baseAmountPaise / 100).toFixed(2)) : undefined,
    gstInr: payment.gstPaise ? Number((payment.gstPaise / 100).toFixed(2)) : undefined,
    gstPercent: payment.gstPercent || GST_PERCENT,
    amountInr: Number(((payment.amountPaise || 0) / 100).toFixed(2)),
    billingCycle: payment.billingCycle,
    paymentId,
    expiresAt: newExpiresAt,
  }).catch(() => {});

  void sendPaymentToUnifiedDashboard({
    transactionId: paymentId || orderId,
    orderId,
    amount: Number(((payment.amountPaise || 0) / 100).toFixed(2)),
    taxAmount: payment.gstPaise ? Number((payment.gstPaise / 100).toFixed(2)) : 0,
    netAmount: payment.baseAmountPaise ? Number((payment.baseAmountPaise / 100).toFixed(2)) : undefined,
    currency: payment.currency || 'INR',
    status: 'completed',
    platform:
      payment.notes?.platform === 'android' || payment.notes?.platform === 'ios'
        ? payment.notes.platform
        : 'web',
    provider: 'razorpay',
    userId: user._id,
    email: user.email,
    name: user.name,
    planId: payment.planId,
    planName: itemName,
    billingCycle: payment.billingCycle || 'monthly',
    transactionDate: now,
    metadata: {
      itemType: payment.itemType,
      invoiceNumber: payment.invoiceNumber || '',
    },
  }).catch(() => {});

  return { alreadyPaid: false, payment, user: freshUser };
}

/**
 * Idempotently revokes benefits when a paid order/payment is refunded via Razorpay.
 */
export async function revokeRefundedPayment({
  paymentId = '',
  orderId = '',
  refundId = '',
  refundAmountPaise = null,
}) {
  const matchOr = [];
  if (paymentId) matchOr.push({ razorpayPaymentId: paymentId });
  if (orderId) matchOr.push({ razorpayOrderId: orderId });
  if (!matchOr.length) return { notFound: true };

  const existing = await Payment.findOne({ status: 'paid', $or: matchOr });
  if (!existing) {
    return { alreadyHandled: true };
  }

  const expectedPaise = Number(existing.amountPaise) || 0;
  const incomingRefundPaise =
    refundAmountPaise !== null && refundAmountPaise !== undefined && Number(refundAmountPaise) > 0
      ? Number(refundAmountPaise)
      : expectedPaise;
  const cumulativeRefunded = (Number(existing.refundedAmountPaise) || 0) + incomingRefundPaise;

  // Partial refund: record refunded amount without revoking full paid subscription until fully refunded
  if (expectedPaise > 0 && cumulativeRefunded < expectedPaise) {
    await Payment.updateOne(
      { _id: existing._id, status: 'paid' },
      { $set: { refundedAmountPaise: cumulativeRefunded, razorpayRefundId: refundId || existing.razorpayRefundId } }
    );
    return { alreadyHandled: false, partialRefund: true, payment: existing };
  }

  const now = new Date();
  const payment = await Payment.findOneAndUpdate(
    { _id: existing._id, status: 'paid' },
    {
      $set: {
        status: 'refunded',
        razorpayRefundId: refundId || '',
        refundedAmountPaise: Math.max(expectedPaise, cumulativeRefunded),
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

  void sendPaymentToUnifiedDashboard({
    transactionId: refundId || payment.razorpayPaymentId || payment.razorpayOrderId,
    orderId: payment.razorpayOrderId,
    transactionType: 'refund',
    amount: Number(((payment.amountPaise || 0) / 100).toFixed(2)),
    refundAmount: Number(((payment.refundedAmountPaise || payment.amountPaise || 0) / 100).toFixed(2)),
    currency: payment.currency || 'INR',
    status: 'refunded',
    platform:
      payment.notes?.platform === 'android' || payment.notes?.platform === 'ios'
        ? payment.notes.platform
        : 'web',
    provider: payment.provider || 'razorpay',
    userId: payment.userId,
    email: user?.email || null,
    name: user?.name || null,
    planId: payment.planId,
    planName: payment.notes?.itemName || payment.planId,
    billingCycle: payment.billingCycle || 'monthly',
    transactionDate: now,
  }).catch(() => {});

  return { alreadyHandled: false, payment };
}

/* GET /api/billing/logo — Public AISA™ brand logo for Razorpay Checkout */
router.get('/logo', (_req, res) => {
  if (!fs.existsSync(AISA_LOGO_PATH)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.sendFile(AISA_LOGO_PATH);
});

/* GET /api/billing/plans — Public catalog + current user's usage & plan if logged in */
router.get('/plans', optionalVerifyToken, async (req, res) => {
  try {
    const current = req.user ? getEffectiveUsage(req.user) : null;
    return res.json({
      currency: 'INR',
      gstPercent: GST_PERCENT,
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
        provider: p.provider || 'razorpay',
        baseAmountInr: p.baseAmountPaise ? Number((p.baseAmountPaise / 100).toFixed(2)) : undefined,
        gstInr: p.gstPaise ? Number((p.gstPaise / 100).toFixed(2)) : undefined,
        amountInr: Number(((p.amountPaise || 0) / 100).toFixed(2)),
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

    const rawPlatform = String(req.body?.platform || 'web').trim().toLowerCase();
    const orderPlatform =
      rawPlatform === 'android' || rawPlatform === 'ios' ? rawPlatform : 'web';

    await Payment.create({
      userId: req.user.id,
      planId: item.planId,
      itemType: item.itemType,
      billingCycle: item.billingCycle,
      provider: 'razorpay',
      baseAmountPaise: item.basePaise,
      gstPaise: item.gstPaise,
      gstPercent: item.gstPercent,
      amountPaise: item.amountPaise,
      currency: order.currency || 'INR',
      razorpayOrderId: order.id,
      status: 'created',
      notes: {
        receipt,
        itemName: item.name,
        baseInr: item.baseInr,
        gstInr: item.gstInr,
        platform: orderPlatform,
      },
    });

    const apiBase = getPublicApiBaseUrl(req);
    const checkoutToken = signCheckoutBridgeToken({ orderId: order.id, userId: req.user.id });
    const checkoutUrl = `${apiBase}/api/billing/checkout/${encodeURIComponent(
      order.id
    )}?token=${encodeURIComponent(checkoutToken)}`;
    const logoUrl = getPublicLogoUrl(apiBase);

    return res.json({
      keyId: env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amount: item.amountPaise,
      baseAmountInr: item.baseInr,
      gstInr: item.gstInr,
      gstPercent: item.gstPercent,
      amountInr: item.amountInr,
      currency: order.currency || 'INR',
      planId: item.planId,
      itemType: item.itemType,
      billingCycle: item.billingCycle,
      name: 'AISA™',
      description: item.description,
      logoUrl,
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
  if (paymentDoc.status === 'refunded') {
    return { status: 409, body: { error: 'This payment order was refunded and cannot be re-activated.', code: 'ORDER_REFUNDED' } };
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

  // Server-to-server verification against Razorpay Payments API (amount, currency, order binding, captured status)
  if (paymentDoc.status !== 'paid') {
    try {
      const rzpPay = await fetchRazorpayPayment(paymentId);
      const rzpOrder = String(rzpPay?.order_id || '').trim();
      const rzpStatus = String(rzpPay?.status || '').toLowerCase();
      const rzpAmount = Number(rzpPay?.amount || 0);
      const rzpCurrency = String(rzpPay?.currency || '').toUpperCase();
      const expectedCurrency = String(paymentDoc.currency || 'INR').toUpperCase();

      if (rzpOrder !== orderId) {
        return { status: 400, body: { error: 'Payment does not match order', code: 'ORDER_MISMATCH' } };
      }
      if (rzpAmount !== Number(paymentDoc.amountPaise) || rzpCurrency !== expectedCurrency) {
        return { status: 400, body: { error: 'Payment amount or currency mismatch', code: 'AMOUNT_MISMATCH' } };
      }
      if (rzpStatus !== 'captured') {
        return { status: 402, body: { error: `Payment is not captured yet (status: ${rzpStatus || 'unknown'}).`, code: 'PAYMENT_NOT_CAPTURED' } };
      }
    } catch (fetchErr) {
      console.error('[billing.verify] Razorpay payment lookup failed:', fetchErr?.response?.data?.error?.description || fetchErr?.message);
      return { status: 502, body: { error: 'Unable to confirm payment with Razorpay right now. Your plan will activate automatically once confirmed.' } };
    }
  }

  const result = await fulfillPaidOrder({ orderId, paymentId, signature });
  if (result.refunded) {
    return { status: 409, body: { error: 'This payment order was refunded and cannot be re-activated.', code: 'ORDER_REFUNDED' } };
  }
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
    if (typeof req.rawBody !== 'string' || !req.rawBody) {
      return res.status(400).json({ error: 'Missing raw webhook body' });
    }
    const expectedSig = crypto
      .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
      .update(req.rawBody)
      .digest('hex');

    if (!timingSafeEqualHex(expectedSig, receivedSig)) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const event = String(req.body?.event || '');
    const webhookEventId = String(req.headers['x-razorpay-event-id'] || '').trim();
    if (webhookEventId) {
      try {
        await PaymentWebhookEvent.create({ _id: webhookEventId, provider: 'razorpay', event });
      } catch (dupErr) {
        if (dupErr?.code === 11000) {
          return res.json({ status: 'duplicate_ignored' });
        }
        throw dupErr;
      }
    }

    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderEntity = req.body?.payload?.order?.entity;
    const refundEntity = req.body?.payload?.refund?.entity;
    const orderId = paymentEntity?.order_id || orderEntity?.id;
    const paymentId = paymentEntity?.id || '';

    if ((event === 'payment.captured' || event === 'order.paid') && orderId && paymentId) {
      const paymentDoc = await Payment.findOne({ razorpayOrderId: orderId });
      if (paymentDoc && paymentDoc.status !== 'refunded') {
        const expectedAmount = Number(paymentDoc.amountPaise || 0);
        const expectedCurrency = String(paymentDoc.currency || 'INR').toUpperCase();
        const entityAmount = Number(paymentEntity?.amount ?? orderEntity?.amount_paid ?? 0);
        const entityCurrency = String(paymentEntity?.currency || orderEntity?.currency || '').toUpperCase();
        const isCaptured =
          (paymentEntity && String(paymentEntity.status || '').toLowerCase() === 'captured') ||
          (orderEntity && String(orderEntity.status || '').toLowerCase() === 'paid');

        if (isCaptured && entityAmount === expectedAmount && entityCurrency === expectedCurrency) {
          await fulfillPaidOrder({ orderId, paymentId, signature: 'webhook_verified' });
        } else {
          console.warn('[billing.webhook] Skipping fulfillment due to status/amount/currency mismatch', {
            orderId,
            paymentId,
            isCaptured,
            entityAmount,
            expectedAmount,
            entityCurrency,
            expectedCurrency,
          });
        }
      }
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
      const refundAmountPaise = refundEntity?.amount ?? null;
      await revokeRefundedPayment({
        paymentId: refundPaymentId,
        orderId,
        refundId,
        refundAmountPaise,
      });
    }

    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('[billing.webhook]', err);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
});

/* POST /api/billing/verify-apple — Server-side Apple App Store StoreKit 2 JWS + legacy receipt verification (iOS IAP) */
const APPLE_ROOT_CA_G3_DER_B64 =
  'MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM6BgD56KyKA==';
const APPLE_ROOT_CA_G3_CERT = new crypto.X509Certificate(Buffer.from(APPLE_ROOT_CA_G3_DER_B64, 'base64'));
const APPLE_ROOT_CA_G3_FINGERPRINT_256 =
  '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79';

function isJwsToken(str) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(str || '').trim());
}

/**
 * Cryptographically verifies an Apple StoreKit 2 signed transaction JWS:
 * validates certificate chain against the official pinned Apple Root CA - G3, checks cert validity dates,
 * and verifies the ES256 signature using the leaf certificate public key.
 */
function verifyAppleStoreKitJws(jws) {
  const token = String(jws || '').trim();
  const decodedComplete = jwt.decode(token, { complete: true });
  const header = decodedComplete?.header;
  if (!header || header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length < 2 || header.x5c.length > 5) {
    throw new Error('Malformed Apple StoreKit JWS header');
  }

  const certs = header.x5c.map((b64) => new crypto.X509Certificate(Buffer.from(String(b64), 'base64')));
  const nowMs = Date.now();
  for (const cert of certs) {
    if (nowMs < cert.validFromDate.getTime() || nowMs > cert.validToDate.getTime()) {
      throw new Error('Expired or not-yet-valid Apple certificate in JWS chain');
    }
  }

  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i].verify(certs[i + 1].publicKey) || !certs[i].checkIssued(certs[i + 1])) {
      throw new Error('Invalid Apple x5c certificate chain signature');
    }
  }

  const topCert = certs[certs.length - 1];
  const topMatchesRoot =
    topCert.fingerprint256 === APPLE_ROOT_CA_G3_FINGERPRINT_256 &&
    topCert.verify(APPLE_ROOT_CA_G3_CERT.publicKey);
  const topSignedByRoot =
    topCert.verify(APPLE_ROOT_CA_G3_CERT.publicKey) &&
    topCert.checkIssued(APPLE_ROOT_CA_G3_CERT);
  if (!topMatchesRoot && !topSignedByRoot) {
    throw new Error('Apple JWS certificate chain is not anchored to Apple Root CA - G3');
  }

  return jwt.verify(token, certs[0].publicKey, { algorithms: ['ES256'] });
}

async function callAppleVerifyEndpoint(url, receiptData) {
  const body = {
    'receipt-data': receiptData,
    'exclude-old-transactions': true,
    ...(env.APPLE_SHARED_SECRET ? { password: env.APPLE_SHARED_SECRET } : {}),
  };
  const { data } = await axios.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    timeout: 15000,
  });
  return data;
}

router.post('/verify-apple', verifyToken, async (req, res) => {
  try {
    const rawReceiptData = String(req.body?.receiptData || req.body?.receipt || '').trim();
    const rawJws = String(req.body?.jwsRepresentation || req.body?.jws || '').trim();
    const jwsToken = isJwsToken(rawJws) ? rawJws : isJwsToken(rawReceiptData) ? rawReceiptData : '';
    const receiptData = isJwsToken(rawReceiptData) ? '' : rawReceiptData;
    const productId = String(req.body?.productId || '').trim();
    const requestedTxId = String(req.body?.transactionId || '').trim();

    if ((!receiptData && !jwsToken) || !productId) {
      return res.status(400).json({
        code: 'MISSING_APPLE_RECEIPT',
        error: 'receiptData or jwsRepresentation, and productId are required.',
        message: 'receiptData or jwsRepresentation, and productId are required.',
      });
    }

    const skuCfg = APPLE_IAP_PRODUCTS[productId];
    if (!skuCfg) {
      return res.status(400).json({
        code: 'INVALID_APPLE_PRODUCT_ID',
        error: 'Unsupported Apple productId.',
        message: 'Unsupported Apple productId.',
      });
    }

    let txId = '';
    let origTxId = '';
    let appleExpiresMs = 0;
    let verifiedEnvironment = 'Production';

    if (jwsToken) {
      let txPayload;
      try {
        txPayload = verifyAppleStoreKitJws(jwsToken);
      } catch (jwsErr) {
        console.warn('[billing.verify-apple] JWS verification failed:', jwsErr?.message || jwsErr);
        return res.status(401).json({
          code: 'APPLE_RECEIPT_INVALID',
          error: 'Apple StoreKit transaction signature verification failed.',
          message: 'Apple StoreKit transaction signature verification failed.',
        });
      }

      const txBundleId = String(txPayload?.bundleId || '').trim();
      if (!txBundleId || txBundleId !== env.APPLE_BUNDLE_ID) {
        return res.status(403).json({
          code: 'APPLE_BUNDLE_MISMATCH',
          error: 'Apple transaction does not belong to AISA™.',
          message: 'Apple transaction does not belong to AISA™.',
        });
      }

      if (String(txPayload?.productId || '').trim() !== productId) {
        return res.status(400).json({
          code: 'APPLE_PRODUCT_NOT_IN_RECEIPT',
          error: 'Purchased product does not match verified Apple transaction.',
          message: 'Purchased product does not match verified Apple transaction.',
        });
      }

      if (txPayload?.revocationDate || txPayload?.revocationReason !== undefined) {
        return res.status(400).json({
          code: 'APPLE_TRANSACTION_REVOKED',
          error: 'This Apple purchase was refunded or revoked.',
          message: 'This Apple purchase was refunded or revoked.',
        });
      }

      txId = String(txPayload?.transactionId || requestedTxId || '').trim();
      origTxId = String(txPayload?.originalTransactionId || txId).trim();
      appleExpiresMs = Number(txPayload?.expiresDate || 0);
      verifiedEnvironment = String(txPayload?.environment || 'Production');
      if (!txId) {
        return res.status(400).json({ error: 'Missing transactionId in verified Apple StoreKit JWS' });
      }
    } else {
      // Legacy PKCS7 receipt path: Apple's documented rule — verify production first; retry sandbox ONLY on 21007
      let appleResp = await callAppleVerifyEndpoint(
        'https://buy.itunes.apple.com/verifyReceipt',
        receiptData
      );
      if (appleResp?.status === 21007) {
        appleResp = await callAppleVerifyEndpoint(
          'https://sandbox.itunes.apple.com/verifyReceipt',
          receiptData
        );
      }

      if (!appleResp || appleResp.status !== 0) {
        return res.status(401).json({
          code: 'APPLE_RECEIPT_INVALID',
          appleStatus: appleResp?.status ?? -1,
          error: 'Apple receipt verification failed.',
          message: 'Apple receipt verification failed.',
        });
      }

      const receiptBundleId = String(appleResp?.receipt?.bundle_id || '').trim();
      if (!receiptBundleId || receiptBundleId !== env.APPLE_BUNDLE_ID) {
        return res.status(403).json({
          code: 'APPLE_BUNDLE_MISMATCH',
          error: 'Apple receipt does not belong to AISA™.',
          message: 'Apple receipt does not belong to AISA™.',
        });
      }

      const candidates = [
        ...(Array.isArray(appleResp.latest_receipt_info) ? appleResp.latest_receipt_info : []),
        ...(Array.isArray(appleResp.receipt?.in_app) ? appleResp.receipt.in_app : []),
      ].filter((tx) => tx && tx.product_id === productId);

      if (!candidates.length) {
        return res.status(400).json({
          code: 'APPLE_PRODUCT_NOT_IN_RECEIPT',
          error: 'Purchased product not found in verified Apple receipt.',
          message: 'Purchased product not found in verified Apple receipt.',
        });
      }

      candidates.sort((a, b) => {
        const aTime = Number(a.expires_date_ms || a.purchase_date_ms || 0);
        const bTime = Number(b.expires_date_ms || b.purchase_date_ms || 0);
        return bTime - aTime;
      });

      const matchedTx =
        (requestedTxId && candidates.find((c) => String(c.transaction_id) === requestedTxId)) ||
        candidates[0];

      txId = String(matchedTx.transaction_id || requestedTxId || '').trim();
      origTxId = String(matchedTx.original_transaction_id || txId).trim();
      if (!txId) {
        return res.status(400).json({ error: 'Missing transaction_id in verified Apple receipt' });
      }

      if (matchedTx.cancellation_date_ms || matchedTx.revocation_date_ms) {
        return res.status(400).json({
          code: 'APPLE_TRANSACTION_REVOKED',
          error: 'This Apple purchase was refunded or revoked.',
          message: 'This Apple purchase was refunded or revoked.',
        });
      }

      appleExpiresMs = Number(matchedTx.expires_date_ms || 0);
      verifiedEnvironment = String(appleResp.environment || 'Production');
    }

    if (skuCfg.itemType === 'plan' && appleExpiresMs > 0 && appleExpiresMs <= Date.now()) {
      return res.status(400).json({
        code: 'APPLE_SUBSCRIPTION_EXPIRED',
        error: 'This Apple subscription has already expired.',
        message: 'This Apple subscription has already expired.',
      });
    }

    const appleOrderKey = `apple_${origTxId}_${txId}`;
    const pricing = computeGstPricing(skuCfg.baseInr);
    const now = new Date();
    const newExpiresAt =
      skuCfg.itemType === 'plan'
        ? appleExpiresMs > Date.now()
          ? new Date(appleExpiresMs)
          : new Date(now.getTime() + skuCfg.durationDays * 24 * 60 * 60 * 1000)
        : null;

    // Atomic insert prevents TOCTOU duplicate-credit race on concurrent /verify-apple calls
    try {
      await Payment.create({
        userId: req.user.id,
        planId: skuCfg.planId,
        itemType: skuCfg.itemType,
        billingCycle: skuCfg.billingCycle,
        provider: 'apple_iap',
        baseAmountPaise: pricing.basePaise,
        gstPaise: pricing.gstPaise,
        gstPercent: pricing.gstPercent,
        amountPaise: pricing.totalPaise,
        currency: 'INR',
        razorpayOrderId: appleOrderKey,
        razorpayPaymentId: txId,
        razorpaySignature: jwsToken ? 'apple_jws_verified' : 'apple_receipt_verified',
        status: 'paid',
        paidAt: now,
        expiresAt: newExpiresAt,
        notes: {
          itemName: skuCfg.name,
          productId,
          originalTransactionId: origTxId,
          environment: verifiedEnvironment,
        },
      });
    } catch (insertErr) {
      if (insertErr?.code === 11000) {
        const freshUser = await User.findById(req.user.id).select('-password');
        const usageSummary = getEffectiveUsage(freshUser);
        return res.json({
          success: true,
          alreadyPaid: true,
          plan: usageSummary.planId,
          subscription: freshUser.subscription,
          usageSummary,
          transactionId: txId,
        });
      }
      throw insertErr;
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (skuCfg.itemType === 'voice_topup') {
      await User.updateOne(
        { _id: user._id },
        { $inc: { 'usage.bonusVoiceSeconds': VOICE_TOPUP_ADDON.bonusSeconds } }
      );
    } else {
      const isUpgradeChange = user.plan !== skuCfg.planId;
      const updateSet = {
        plan: skuCfg.planId,
        'subscription.billingCycle': skuCfg.billingCycle,
        'subscription.status': 'active',
        'subscription.startedAt': now,
        'subscription.expiresAt': newExpiresAt,
        'subscription.lastOrderId': appleOrderKey,
        'subscription.lastPaymentId': txId,
      };
      if (isUpgradeChange) {
        updateSet['usage.monthlyUploadCount'] = 0;
        updateSet['usage.monthlyVoiceSecondsUsed'] = 0;
        updateSet['usage.monthlyResetKey'] = getIstMonthKey(now);
      }
      await User.updateOne({ _id: user._id }, { $set: updateSet });
    }

    const freshUser = await User.findById(user._id).select('-password');
    const usageSummary = getEffectiveUsage(freshUser);

    void sendPaymentReceiptEmail(user.email, user.name, {
      itemName: `${skuCfg.name} (App Store)`,
      amountInr: pricing.totalInr,
      billingCycle: skuCfg.billingCycle,
      paymentId: txId,
      expiresAt: newExpiresAt,
    }).catch(() => {});

    void sendPaymentToUnifiedDashboard({
      transactionId: txId,
      orderId: appleOrderKey,
      amount: pricing.totalInr,
      taxAmount: pricing.gstInr || 0,
      netAmount: pricing.baseInr,
      currency: 'INR',
      status: 'completed',
      platform: 'ios',
      provider: 'app_store',
      userId: user._id,
      email: user.email,
      name: user.name,
      planId: skuCfg.planId,
      planName: skuCfg.name,
      billingCycle: skuCfg.billingCycle || 'monthly',
      transactionDate: now,
      isTest: String(verifiedEnvironment || '').toLowerCase() === 'sandbox',
      metadata: {
        itemType: skuCfg.itemType,
        productId,
        originalTransactionId: origTxId,
        environment: verifiedEnvironment,
      },
    }).catch(() => {});

    return res.json({
      success: true,
      alreadyPaid: false,
      plan: usageSummary.planId,
      subscription: freshUser.subscription,
      usageSummary,
      transactionId: txId,
    });
  } catch (err) {
    console.error('[billing.verify-apple]', err?.message || err);
    return res.status(502).json({
      error: 'Unable to verify Apple purchase right now. Please try restoring purchases.',
      message: 'Unable to verify Apple purchase right now. Please try restoring purchases.',
    });
  }
});

/* GET /api/billing/checkout/:orderId?token=... — Mobile In-App WebView / WebBrowser Razorpay Checkout Bridge */
router.get('/checkout/:orderId', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');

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

    const apiBase = getPublicApiBaseUrl(req);
    const logoUrl = getPublicLogoUrl(apiBase);
    const itemName = payment.notes?.itemName || `AISA™ ${payment.planId}`;
    const totalInr = Number(((payment.amountPaise || 0) / 100).toFixed(2));
    const baseInr = payment.baseAmountPaise
      ? Number((payment.baseAmountPaise / 100).toFixed(2))
      : totalInr;
    const gstInr = payment.gstPaise ? Number((payment.gstPaise / 100).toFixed(2)) : 0;

    const payload = JSON.stringify({
      key: env.RAZORPAY_KEY_ID,
      amount: payment.amountPaise,
      currency: payment.currency || 'INR',
      orderId,
      name: 'AISA™',
      description: itemName,
      image: logoUrl,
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
    .card{width:100%;max-width:400px;background:#fff;border-radius:22px;padding:26px 22px;box-shadow:0 16px 40px rgba(79,70,229,.12);text-align:center}
    .logo{width:54px;height:54px;border-radius:14px;object-fit:contain;margin-bottom:8px}
    .badge{display:inline-block;padding:4px 12px;border-radius:999px;background:#eef2ff;color:#4f46e5;font-size:11.5px;font-weight:700;margin-bottom:8px}
    h1{margin:0 0 6px;font-size:19px}
    p{margin:0 0 16px;font-size:13.5px;color:#475569;line-height:1.5}
    .price{font-size:30px;font-weight:900;color:#4f46e5;margin:6px 0 4px}
    .gst{font-size:12px;color:#059669;font-weight:600;margin-bottom:16px}
    .btn{display:inline-block;width:100%;box-sizing:border-box;padding:13px 18px;border:none;border-radius:13px;background:#4f46e5;color:#fff;font-size:15px;font-weight:700;cursor:pointer;text-decoration:none}
    .btn.secondary{background:#f1f5f9;color:#334155;margin-top:10px}
    .ok{color:#059669;font-weight:700}
    .err{color:#dc2626;font-weight:600}
  </style>
</head>
<body>
  <div class="card">
    <img class="logo" src="${escapeHtml(logoUrl)}" alt="AISA™" onerror="this.style.display='none'" />
    <div><span class="badge">AISA™ Secure Payment</span></div>
    <h1>${escapeHtml(itemName)}</h1>
    <div class="price">₹${escapeHtml(formatInrText(totalInr))}</div>
    ${
      gstInr > 0
        ? `<div class="gst">Base ₹${escapeHtml(formatInrText(baseInr))} + 18% GST ₹${escapeHtml(formatInrText(gstInr))}</div>`
        : ''
    }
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

    function notifyNative(msg) {
      try {
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(JSON.stringify(msg));
          return true;
        }
      } catch (e) {}
      return false;
    }

    function showSuccess(verifiedData) {
      statusEl.className = 'ok';
      statusEl.textContent = 'Payment confirmed! Activating your AISA™ plan...';
      payBtn.style.display = 'none';
      const sentToApp = notifyNative({
        type: 'PAYMENT_SUCCESS',
        planId: cfg.planId,
        orderId: cfg.orderId,
        paymentId: verifiedData && verifiedData.paymentId ? verifiedData.paymentId : '',
      });
      if (!sentToApp) {
        returnBtn.href = 'aimall://plans?payment=success&plan=' + encodeURIComponent(cfg.planId);
        returnBtn.style.display = 'inline-block';
        setTimeout(function () { window.location.href = returnBtn.href; }, 800);
      }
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
        image: cfg.image,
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
            showSuccess(data);
          } catch (e) {
            statusEl.className = 'err';
            statusEl.textContent = e.message || 'Verification pending. Your payment will sync automatically.';
            notifyNative({ type: 'PAYMENT_ERROR', message: statusEl.textContent });
            returnBtn.style.display = 'inline-block';
          }
        },
        modal: {
          ondismiss: function () {
            statusEl.textContent = 'Payment cancelled. Tap Pay Now to retry or close this window.';
            const sentToApp = notifyNative({ type: 'PAYMENT_CANCELLED' });
            if (!sentToApp) {
              returnBtn.href = 'aimall://plans?payment=cancelled';
              returnBtn.style.display = 'inline-block';
            }
          },
        },
      });
      rzp.open();
    }

    window.addEventListener('load', function () { setTimeout(openCheckout, 200); });
  </script>
</body>
</html>`);
  } catch (err) {
    console.error('[billing.checkout-page]', err);
    return res.status(500).send('<h2>Unable to load checkout page.</h2>');
  }
});

export default router;
