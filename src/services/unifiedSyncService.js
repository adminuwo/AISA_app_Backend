import axios from 'axios';
import { env } from '../config/env.js';

let warnedMissingUrl = false;

/**
 * Dispatches real-time payment/refund events from AISA to the UWO Unified Dashboard (`/api/revenue/ingest`).
 * Non-blocking and fault-tolerant: never fails or delays customer billing flows.
 */
export async function sendPaymentToUnifiedDashboard(paymentData) {
  if (!paymentData || (!paymentData.transactionId && !paymentData.paymentId)) {
    console.warn('[UnifiedSync] Skipped payment dispatch: missing transaction/payment ID.');
    return { success: false, error: 'missing_transaction_id' };
  }

  const baseUrl = env.UNIFIED_DASHBOARD_URL;
  if (!baseUrl) {
    if (!warnedMissingUrl) {
      warnedMissingUrl = true;
      console.warn(
        '[UnifiedSync] UNIFIED_DASHBOARD_URL is not configured; skipping Unified Dashboard revenue sync.'
      );
    }
    return { success: false, error: 'unified_dashboard_url_not_configured' };
  }

  const txId = String(paymentData.transactionId || paymentData.paymentId).trim();
  const normalizedBase = baseUrl.replace(/\/api$/i, '');
  const endpoint = `${normalizedBase}/api/revenue/ingest`;

  const payload = {
    product_code: 'aisa',
    product_name: 'AISA Assistant',
    platform: paymentData.platform || 'web',
    provider: paymentData.provider || 'razorpay',
    transaction_id: txId,
    order_id: paymentData.orderId || null,
    transaction_type: paymentData.transactionType || 'payment',
    amount: Number(paymentData.amount) || 0,
    tax_amount: Number(paymentData.taxAmount) || 0,
    fee_amount: Number(paymentData.feeAmount) || 0,
    refund_amount: Number(paymentData.refundAmount) || 0,
    net_amount: paymentData.netAmount !== undefined ? Number(paymentData.netAmount) : undefined,
    currency: String(paymentData.currency || 'INR').toUpperCase(),
    status: String(paymentData.status || 'completed').toLowerCase(),
    customer_id: paymentData.userId ? String(paymentData.userId) : null,
    customer_email: paymentData.email || null,
    customer_name: paymentData.name || null,
    plan_id: paymentData.planId ? String(paymentData.planId) : null,
    plan_name: paymentData.planName || null,
    billing_cycle: paymentData.billingCycle || 'monthly',
    transaction_date: paymentData.transactionDate
      ? new Date(paymentData.transactionDate).toISOString()
      : new Date().toISOString(),
    is_test: Boolean(paymentData.isTest || txId.startsWith('mock_')),
    metadata: {
      source_app: 'aisa',
      app_version: '1.0.15',
      ...(paymentData.metadata || {}),
    },
  };

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (env.UNIFIED_APP_KEY) {
      headers['X-Application-Key'] = env.UNIFIED_APP_KEY;
    }

    const response = await axios.post(endpoint, payload, {
      headers,
      timeout: 8000,
    });

    console.info(
      `[UnifiedSync] Pushed ${payload.transaction_type} '${txId}' (${payload.currency} ${payload.amount}) -> ${response.status}`
    );
    return { success: true, data: response.data };
  } catch (error) {
    const errorDetail =
      error?.response?.data?.detail || error?.response?.data?.message || error?.message || 'unknown_error';
    console.warn(`[UnifiedSync] Could not push '${txId}' to Unified Dashboard: ${errorDetail}`);
    return { success: false, error: errorDetail };
  }
}

export default {
  sendPaymentToUnifiedDashboard,
};
