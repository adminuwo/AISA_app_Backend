import crypto from 'crypto';
import { Router } from 'express';
import { env } from '../config/env.js';
import User from '../models/User.js';
import { signToken } from '../utils/jwt.js';
import { generateOTP, normEmail } from '../utils/helpers.js';
import { extractDeviceInfo, recordDeviceAndNotify } from '../utils/deviceTracking.js';
import { sendVerificationEmail, welcomeEmail } from '../services/email.service.js';
import { checkBurstLimit, getClientIp } from '../services/usage.service.js';

const router = Router();
const MAX_VERIFY_ATTEMPTS = 5;

function hashOtp(email, otp) {
  const secret = env.JWT_SECRET || 'otp_hmac_fallback';
  return crypto.createHmac('sha256', secret).update(`${normEmail(email)}:${String(otp || '').trim()}`).digest('hex');
}

function timingSafeStrEqual(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(s1, 'utf8'), Buffer.from(s2, 'utf8'));
  } catch {
    return false;
  }
}

function matchesStoredOtp(stored, email, otp) {
  const cleanStored = String(stored || '').trim();
  const cleanOtp = String(otp || '').trim();
  if (!cleanStored || !cleanOtp) return false;
  if (cleanStored.length === 64 && /^[a-f0-9]+$/i.test(cleanStored)) {
    return timingSafeStrEqual(cleanStored, hashOtp(email, cleanOtp));
  }
  return timingSafeStrEqual(cleanStored, cleanOtp);
}

/* POST /api/email_varification  { email, code }  (path spelling kept for the app) */
router.post('/', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const email = normEmail(req.body.email);
    const code = String(req.body.code || '').trim();
    if (!email || !code) return res.status(400).json({ msg: 'Email and code are required', error: 'Email and code are required' });

    if (!checkBurstLimit(`email_verify:ip:${ip}`, 10) || !checkBurstLimit(`email_verify:email:${email}`, 6)) {
      return res.status(429).json({ msg: 'Too many verification attempts. Please wait a minute.', error: 'Too many verification attempts. Please wait a minute.' });
    }

    const user = await User.findOne({ email }).select(
      '+verificationCode +verificationCodeExpires +verificationCodeAttempts'
    );
    if (!user || !user.verificationCode) {
      return res.status(401).json({ msg: 'Invalid or expired verification code', error: 'Invalid or expired verification code' });
    }
    if (user.verificationCodeExpires && user.verificationCodeExpires <= new Date()) {
      user.verificationCode = undefined;
      user.verificationCodeExpires = undefined;
      user.verificationCodeAttempts = 0;
      await user.save().catch(() => {});
      return res.status(401).json({ msg: 'Invalid or expired verification code', error: 'Invalid or expired verification code' });
    }

    if (!matchesStoredOtp(user.verificationCode, email, code)) {
      const nextAttempts = (Number(user.verificationCodeAttempts) || 0) + 1;
      if (nextAttempts >= MAX_VERIFY_ATTEMPTS) {
        user.verificationCode = undefined;
        user.verificationCodeExpires = undefined;
        user.verificationCodeAttempts = 0;
      } else {
        user.verificationCodeAttempts = nextAttempts;
      }
      await user.save().catch(() => {});
      return res.status(401).json({ msg: 'Incorrect verification code', error: 'Incorrect verification code' });
    }

    user.isVerified = true;
    user.emailVerifiedByProvider = true;
    user.verificationCode = undefined;
    user.verificationCodeExpires = undefined;
    user.verificationCodeAttempts = 0;
    await recordDeviceAndNotify(user, req, { isSignup: true });
    const token = signToken(user, { fp: extractDeviceInfo(req).fingerprint });
    void welcomeEmail(user.name, user.email).catch(() => {});
    res.status(201).json({
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
      msg: 'successfully registered',
      message: 'successfully registered',
      token,
    });
  } catch (err) {
    console.error('[email-verify]', err);
    res.status(500).json({ msg: 'Server error during verification', error: 'Server error during verification' });
  }
});

/* POST /api/email_varification/resend  { email } */
router.post('/resend', async (req, res) => {
  try {
    const email = normEmail(req.body.email);
    const ip = getClientIp(req);
    if (!email) return res.status(400).json({ error: 'Email is required', message: 'Email is required' });
    if (!checkBurstLimit(`otp_resend:ip:${ip}`, 5) || !checkBurstLimit(`otp_resend:${email}`, 1)) {
      return res.status(429).json({
        code: 'OTP_RESEND_COOLDOWN',
        error: 'Please wait 60 seconds before requesting another verification email.',
        message: 'Please wait 60 seconds before requesting another verification email.',
        retryAfterSec: 60,
      });
    }
    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    if (user.isVerified) return res.status(400).json({ error: 'Email already verified', message: 'Email already verified' });

    const otp = generateOTP();
    user.verificationCode = hashOtp(email, otp);
    user.verificationCodeExpires = new Date(Date.now() + 15 * 60 * 1000);
    user.verificationCodeAttempts = 0;
    await user.save();
    await sendVerificationEmail(user.email, user.name, otp);
    res.json({ message: 'Verification code resent successfully' });
  } catch (err) {
    console.error('[email-resend]', err);
    res.status(500).json({ error: 'Server error during resend', message: 'Server error during resend' });
  }
});

export default router;

