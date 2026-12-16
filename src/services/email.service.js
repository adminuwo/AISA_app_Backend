import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { env } from '../config/env.js';
import { escapeHtml } from '../utils/helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(__dirname, '../../assets/aisa-logo.png');
const readLogo = () => (fs.existsSync(LOGO_PATH) ? fs.readFileSync(LOGO_PATH) : null);

const stripHtml = (html) =>
  String(html).replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

let resendClient = null;
let smtpTransport = null;

/**
 * Sends an email via Resend, falling back to Gmail SMTP. If neither is configured the
 * send is skipped (returns null). Throws only when throwOnError is true.
 */
export async function sendBrandedEmail({
  to,
  subject,
  html,
  replyTo,
  senderName = 'AISA™',
  throwOnError = false,
}) {
  const from = `"${senderName}" <${env.EMAIL}>`;
  const recipients = Array.isArray(to) ? to : [to];
  const logo = readLogo();
  let lastError = null;

  if (env.RESEND_API_KEY) {
    try {
      resendClient ||= new Resend(env.RESEND_API_KEY);
      const res = await resendClient.emails.send({
        from,
        to: recipients,
        subject,
        html,
        text: stripHtml(html),
        ...(replyTo ? { replyTo } : {}),
        ...(logo
          ? { attachments: [{ filename: 'aisa-logo.png', content: logo, contentId: 'aisa-logo' }] }
          : {}),
      });
      if (res?.error) throw new Error(res.error.message || 'Resend error');
      return res;
    } catch (err) {
      lastError = err;
      console.warn('[email] Resend failed:', err.message);
    }
  }

  if (env.EMAIL && env.EMAIL_PASS_KEY) {
    try {
      smtpTransport ||= nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        auth: { user: env.EMAIL, pass: env.EMAIL_PASS_KEY },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 10000,
      });
      return await smtpTransport.sendMail({
        from,
        to: recipients.join(','),
        subject,
        html,
        text: stripHtml(html),
        ...(replyTo ? { replyTo } : {}),
        ...(logo
          ? { attachments: [{ filename: 'aisa-logo.png', content: logo, cid: 'aisa-logo' }] }
          : {}),
      });
    } catch (err) {
      lastError = err;
      console.warn('[email] SMTP failed:', err.message);
    }
  } else if (!env.RESEND_API_KEY) {
    console.warn(`[email] No provider configured, skipping "${subject}"`);
  }

  if (lastError && throwOnError) throw lastError;
  return null;
}

const layout = (title, body) => `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<div style="max-width:560px;margin:24px auto;background:#fff;border-radius:12px;padding:28px">
<div style="text-align:center;margin-bottom:16px"><img src="cid:aisa-logo" alt="AISA" height="48" /></div>
<h2 style="margin:0 0 12px;font-size:20px">${title}</h2>${body}
<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0"/>
<p style="font-size:12px;color:#6b7280">© AISA™ · AI-MALL. If you did not request this, you can ignore this email.</p>
</div></body></html>`;

const otpBox = (code) =>
  `<div style="font-size:32px;letter-spacing:8px;font-weight:700;text-align:center;background:#f3f4f6;border-radius:8px;padding:14px;margin:16px 0">${escapeHtml(code)}</div>`;

export const sendVerificationEmail = (email, name, code) =>
  sendBrandedEmail({
    to: email,
    subject: 'Verify Your Email — AISA™',
    html: layout('Verify your email', `<p>Hi ${escapeHtml(name)}, use this code to verify your email:</p>${otpBox(code)}`),
  });

export const welcomeEmail = (name, email) =>
  sendBrandedEmail({
    to: email,
    subject: `Welcome to AISA™, ${name}!`,
    html: layout(
      `Welcome, ${escapeHtml(name)}!`,
      `<p>Your AISA™ account is ready.</p><p><a href="${escapeHtml(env.FRONTEND_URL)}">Open AI-MALL</a></p>`
    ),
  });

export const sendResetPasswordOTPEmail = (email, name, otp) =>
  sendBrandedEmail({
    to: email,
    subject: 'Your Password Reset OTP — AISA™',
    throwOnError: true,
    html: layout(
      'Password reset',
      `<p>Hi ${escapeHtml(name)}, use this OTP to reset your password. It expires in 10 minutes.</p>${otpBox(otp)}`
    ),
  });

export const sendPasswordResetSuccessEmail = (email, name) =>
  sendBrandedEmail({
    to: email,
    subject: 'Password Updated Successfully — AISA™',
    html: layout('Password updated', `<p>Hi ${escapeHtml(name)}, your password was changed successfully.</p>`),
  });

const deviceBody = (name, intro, d) =>
  `<p>Hi ${escapeHtml(name)}, ${intro}</p><ul><li>Device: ${escapeHtml(d.deviceLabel)}</li><li>IP: ${escapeHtml(
    d.ip
  )}</li><li>Time: ${escapeHtml(d.timestamp)}</li></ul><p>If this wasn't you, change your password immediately.</p>`;

export const sendLoginAlertEmail = (email, name, d) =>
  sendBrandedEmail({
    to: email,
    subject: 'New Sign-In to Your AISA™ Account',
    html: layout('New sign-in', deviceBody(name, 'we noticed a sign-in to your account.', d)),
  });

export const sendNewDeviceAlertEmail = (email, name, d) =>
  sendBrandedEmail({
    to: email,
    subject: 'New Device Sign-In Alert — AISA™',
    html: layout('New device sign-in', deviceBody(name, 'your account was accessed from a new device.', d)),
  });

export const sendAccountDeletedEmail = (email, name) =>
  sendBrandedEmail({
    to: email,
    subject: 'Your AISA™ Account Has Been Deleted',
    html: layout('Account deleted', `<p>Hi ${escapeHtml(name)}, your account (${escapeHtml(email)}) has been deleted.</p>`),
  });

export const sendSupportTicketEmail = ({ ticketId, name, email, issueType, subject, message }) =>
  sendBrandedEmail({
    to: env.SUPPORT_EMAIL,
    replyTo: email,
    subject: `[AISA™ Support] ${issueType}`,
    html: layout(
      'New support ticket',
      `<ul><li>Ticket: ${escapeHtml(ticketId)}</li><li>Name: ${escapeHtml(name)}</li><li>Email: ${escapeHtml(
        email
      )}</li><li>Type: ${escapeHtml(issueType)}</li><li>Subject: ${escapeHtml(subject)}</li></ul><p>${escapeHtml(
        message
      ).replace(/\n/g, '<br/>')}</p>`
    ),
  });

export const sendFeedbackEmail = ({ type, userName, userEmail, prompt, responseText, details }) =>
  sendBrandedEmail({
    to: env.FEEDBACK_EMAIL || env.SUPPORT_EMAIL,
    subject: `[AISA™ Feedback] ${type === 'thumbs_up' ? '👍 Good' : '👎 Bad'} response`,
    html: layout(
      type === 'thumbs_up' ? '👍 Good response' : '👎 Bad response',
      `<ul><li>User: ${escapeHtml(userName || 'Unknown')}</li><li>Email: ${escapeHtml(
        userEmail || 'Unknown'
      )}</li></ul><p><b>Prompt</b><br/>${escapeHtml(prompt || '—')}</p><p><b>Response</b><br/>${escapeHtml(
        responseText || '—'
      )}</p><p><b>Details</b><br/>${escapeHtml(details || '—')}</p>`
    ),
  });

const formatMoneyInr = (val) => {
  const num = Number(val) || 0;
  return Number.isInteger(num) ? String(num) : num.toFixed(2);
};

export const sendPaymentReceiptEmail = (
  email,
  name,
  { itemName, amountInr, baseAmountInr, gstInr, gstPercent = 18, invoiceNumber, billingCycle, paymentId, expiresAt }
) =>
  sendBrandedEmail({
    to: email,
    subject: `Payment Confirmed — ${itemName} (AISA™)`,
    html: layout(
      'Payment confirmed',
      `<p>Hi ${escapeHtml(name || 'there')}, thank you for upgrading your AISA™ experience!</p>
      <ul>
        ${invoiceNumber ? `<li><b>Invoice No:</b> ${escapeHtml(invoiceNumber)}</li>` : ''}
        <li><b>Item:</b> ${escapeHtml(itemName)}</li>
        ${
          baseAmountInr && gstInr
            ? `<li><b>Base Amount:</b> ₹${escapeHtml(formatMoneyInr(baseAmountInr))}</li>
        <li><b>GST (${escapeHtml(String(gstPercent))}%):</b> ₹${escapeHtml(formatMoneyInr(gstInr))}</li>`
            : ''
        }
        <li><b>Total Paid:</b> ₹${escapeHtml(formatMoneyInr(amountInr))}</li>
        <li><b>Billing:</b> ${escapeHtml(billingCycle === 'yearly' ? 'Annual (365 days)' : billingCycle === 'one_time' ? 'One-Time Add-On (Never Expires)' : 'Monthly (30 days)')}</li>
        <li><b>Payment ID:</b> ${escapeHtml(paymentId || '—')}</li>
        ${expiresAt ? `<li><b>Valid Until:</b> ${escapeHtml(new Date(expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }))}</li>` : ''}
      </ul>
      <p><a href="${escapeHtml(env.FRONTEND_URL)}">Open AISA™</a></p>`
    ),
  });

