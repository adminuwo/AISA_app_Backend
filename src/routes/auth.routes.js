import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import User from '../models/User.js';
import ChatSession from '../models/ChatSession.js';
import { env } from '../config/env.js';
import { verifyToken } from '../middleware/auth.js';
import { signToken } from '../utils/jwt.js';
import { generateOTP, normEmail } from '../utils/helpers.js';
import {
  buildActiveSessionsList,
  extractDeviceInfo,
  markDeviceLoggedOut,
  recordDeviceAndNotify,
  touchActiveDevice,
} from '../utils/deviceTracking.js';
import {
  sendPasswordResetSuccessEmail,
  sendResetPasswordOTPEmail,
  welcomeEmail,
} from '../services/email.service.js';
import { checkBurstLimit, getClientIp, getEffectiveUsage, resolveEffectivePlanId } from '../services/usage.service.js';

const router = Router();
const fail = (res, status, error) => res.status(status).json({ error, message: error });
const MAX_OTP_ATTEMPTS = 5;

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

const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_ALLOWED_AUDIENCES = Array.from(
  new Set(
    [
      'com.uwo.aisa',
      'com.uwo.aisa.web',
      'host.exp.Exponent',
      ...(process.env.APPLE_CLIENT_ID ? [process.env.APPLE_CLIENT_ID.trim()] : []),
      ...(process.env.APPLE_WEB_CLIENT_ID ? [process.env.APPLE_WEB_CLIENT_ID.trim()] : []),
    ].filter(Boolean)
  )
);
const GOOGLE_ALLOWED_AUDIENCES = Array.from(
  new Set(
    [
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_MOBILE_WEB_CLIENT_ID,
      env.GOOGLE_ANDROID_CLIENT_ID,
      env.GOOGLE_ANDROID_DEV_CLIENT_ID,
      env.GOOGLE_IOS_CLIENT_ID,
    ]
      .flatMap((v) => String(v || '').split(','))
      .map((v) => v.trim())
      .filter(Boolean)
  )
);
let appleJwksCache = { keys: [], fetchedAt: 0 };

async function getApplePublicKeys(forceRefresh = false) {
  const fresh = !forceRefresh && appleJwksCache.keys.length > 0 && Date.now() - appleJwksCache.fetchedAt < 6 * 60 * 60 * 1000;
  if (fresh) return appleJwksCache.keys;
  const { data } = await axios.get(APPLE_KEYS_URL, { timeout: 10000 });
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  if (!keys.length) throw new Error('Unable to load Apple signing keys');
  appleJwksCache = { keys, fetchedAt: Date.now() };
  return keys;
}

async function verifyAppleIdentityToken(identityToken) {
  const decodedHeader = jwt.decode(identityToken, { complete: true });
  const kid = decodedHeader?.header?.kid;
  if (!kid) throw new Error('Missing key id in Apple identity token');

  let keys = await getApplePublicKeys(false);
  let jwk = keys.find((k) => k.kid === kid);
  if (!jwk) {
    keys = await getApplePublicKeys(true);
    jwk = keys.find((k) => k.kid === kid);
  }
  if (!jwk) throw new Error('Matching Apple public signing key not found');

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const payload = jwt.verify(identityToken, publicKey, {
    algorithms: ['RS256'],
    issuer: APPLE_ISSUER,
    audience: APPLE_ALLOWED_AUDIENCES,
  });

  if (!payload || !payload.sub) {
    throw new Error('Invalid Apple identity token payload');
  }
  return payload;
}

function parseAppleFullName(fullName) {
  if (!fullName) return '';
  if (typeof fullName === 'string') return fullName.trim();
  if (typeof fullName === 'object') {
    const parts = [
      fullName.givenName || fullName.firstName,
      fullName.middleName,
      fullName.familyName || fullName.lastName,
    ]
      .map((p) => String(p || '').trim())
      .filter(Boolean);
    return parts.join(' ').trim();
  }
  return '';
}

/** Detects country/region/city/timezone from client IP (fire-and-forget, never blocks auth). */
async function detectAndSaveUserLocation(user, req) {
  try {
    const info = extractDeviceInfo(req);
    const ip = info.ip;
    if (!ip || ip === 'Unavailable' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1)/.test(ip)) {
      return;
    }
    const res = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/json/`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return;
    const geo = await res.json().catch(() => null);
    if (!geo || geo.error || !geo.country_name) return;

    const parts = [geo.city, geo.region, geo.country_name].filter(Boolean);
    const locationLabel = parts.join(', ') || geo.country_name;
    const $set = {
      'profile.settings.country': geo.country_name,
      'personalizations.region': locationLabel,
      'personalizations.countryCode': geo.country_code || '',
    };
    if (geo.timezone) $set['profile.settings.timezone'] = geo.timezone;
    await User.updateOne({ _id: user._id }, { $set });
  } catch {
    /* non-fatal */
  }
}

/** Links any guest chat sessions from this device fingerprint to the newly logged-in user. */
async function linkGuestSessionsToUser(user, req) {
  try {
    const fp = String(req.headers['x-device-fingerprint'] || '').trim();
    if (!fp) return;
    const guestId = `guest_${fp}`;
    const sessions = await ChatSession.find({ guestId, userId: null }).select('_id');
    if (!sessions.length) return;
    const ids = sessions.map((s) => s._id);
    await ChatSession.updateMany({ _id: { $in: ids } }, { $set: { userId: user._id } });
    await User.updateOne({ _id: user._id }, { $addToSet: { chatSessions: { $each: ids } } });
  } catch {
    /* non-fatal */
  }
}

/* ---------- POST /signup ---------- */
router.post('/signup', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const name = String(req.body.name || '').trim().slice(0, 80);
    const email = normEmail(req.body.email);
    const password = String(req.body.password || '');
    if (!name || !email || !password) return fail(res, 400, 'Name, email and password are required');
    if (email.length > 160 || !/^\S+@\S+\.\S+$/.test(email)) return fail(res, 400, 'Please enter a valid email address');
    if (password.length < 6 || password.length > 128) return fail(res, 400, 'Password must be between 6 and 128 characters');

    if (
      !checkBurstLimit(`signup:ip:${ip}`, 5, 15 * 60_000) ||
      !checkBurstLimit(`signup:email:${email}`, 3, 15 * 60_000)
    ) {
      return fail(res, 429, 'Too many signup attempts. Please wait a few minutes and try again.');
    }

    if (await User.findOne({ email })) return fail(res, 400, 'User Already Exists With This Email');

    const hashed = await bcrypt.hash(password, await bcrypt.genSalt(10));
    const user = await User.create({
      name,
      email,
      password: hashed,
      isVerified: true,
      emailVerifiedByProvider: false,
    });
    await recordDeviceAndNotify(user, req, { isSignup: true });
    await linkGuestSessionsToUser(user, req);
    void detectAndSaveUserLocation(user, req);
    const token = signToken(user, { fp: extractDeviceInfo(req).fingerprint });
    void welcomeEmail(name, email).catch(() => {});

    res.status(201).json({
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
      message: 'Account created successfully',
      token,
    });
  } catch (err) {
    console.error('[signup]', err);
    fail(res, 500, 'Server error during signup');
  }
});

/* ---------- POST /login ---------- */
router.post('/login', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const email = normEmail(req.body.email);
    const password = String(req.body.password || '');
    if (!email || !password) return fail(res, 400, 'Email and password are required');

    if (!checkBurstLimit(`login:ip:${ip}`, 20) || !checkBurstLimit(`login:email:${email}`, 10)) {
      return fail(res, 429, 'Too many login attempts. Please wait a minute and try again.');
    }

    const user = await User.findOne({ email });
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return fail(res, 401, 'Invalid email or password.');
    }
    if (user.isBlocked) return fail(res, 403, 'Your account has been blocked. Please contact support.');

    const token = signToken(user, { fp: extractDeviceInfo(req).fingerprint });
    user.lastLogin = new Date();
    await recordDeviceAndNotify(user, req); // saves lastLogin too
    await linkGuestSessionsToUser(user, req);
    void detectAndSaveUserLocation(user, req);

    res.status(200).json({
      id: user._id,
      name: user.name,
      email: user.email,
      message: 'LogIn Successfully',
      token,
      role: user.role,
      plan: resolveEffectivePlanId(user),
      avatar: user.avatar,
      personalizations: user.personalizations,
    });
  } catch (err) {
    console.error('[login]', err);
    fail(res, 500, 'Server error during login');
  }
});

/* ---------- POST /google ---------- */
router.post('/google', async (req, res) => {
  try {
    const idToken = req.body.token || req.body.id_token || req.body.idToken;
    const accessToken = req.body.access_token;
    let email;
    let name;
    let picture;

    if (idToken) {
      try {
        const audience = GOOGLE_ALLOWED_AUDIENCES;
        const ticket = await new OAuth2Client(env.GOOGLE_CLIENT_ID).verifyIdToken({ idToken, audience });
        const p = ticket.getPayload();
        if (p?.email && p?.email_verified === true) {
          email = p.email;
          name = p.name;
          picture = p.picture;
        }
      } catch (e) {
        if (!accessToken) throw e;
      }
    }
    if (!email && accessToken) {
      // Verify the access_token belongs to one of AISA's registered OAuth clients (prevents third-party token reuse)
      const { data: tokenInfo } = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
        params: { access_token: accessToken },
        timeout: 10000,
      });
      const tokenAud = String(tokenInfo?.aud || tokenInfo?.azp || '').trim();
      const isVerified = tokenInfo?.email_verified === true || tokenInfo?.email_verified === 'true';
      if (!tokenAud || !GOOGLE_ALLOWED_AUDIENCES.includes(tokenAud)) {
        return fail(res, 401, 'Google access token audience is not authorized for AISA™.');
      }
      if (!isVerified) {
        return fail(res, 401, 'Google email address must be verified.');
      }
      const { data } = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 10000,
      });
      if (data?.email && data?.email_verified === true) {
        email = data.email;
        name = data.name;
        picture = data.picture;
      }
    }
    if (!email) return fail(res, 401, 'Missing valid verified Google token or email');

    email = normEmail(email);
    const googleName = String(name || '').trim();
    name = googleName || email.split('@')[0] || 'User';

    let user = await User.findOne({ email });
    let isNew = false;
    if (!user) {
      isNew = true;
      user = await User.create({
        name,
        email,
        avatar: picture || '/User.jpeg',
        isVerified: true,
        emailVerifiedByProvider: true,
        password: crypto.randomBytes(16).toString('hex'),
      });
    } else {
      if (user.isBlocked) return fail(res, 403, 'Your account has been blocked. Please contact support.');
      // SECURITY: Prevent Pre-Account Takeover (email squatting via unverified /signup before victim uses Google OAuth)
      if (!user.emailVerifiedByProvider) {
        const now = new Date();
        user.password = crypto.randomBytes(16).toString('hex');
        user.passwordChangedAt = now;
        user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
        user.knownDevices.forEach((d) => {
          d.isActive = false;
          d.loggedOutAt = now;
        });
        user.markModified('knownDevices');
        user.emailVerifiedByProvider = true;
      }
      if (googleName) user.name = googleName;
      if (picture && (!user.avatar || user.avatar === '/User.jpeg')) user.avatar = picture;
    }

    const token = signToken(user, { fp: extractDeviceInfo(req).fingerprint });
    user.lastLogin = new Date();
    await recordDeviceAndNotify(user, req, { isSignup: isNew });
    await linkGuestSessionsToUser(user, req);
    void detectAndSaveUserLocation(user, req);
    if (isNew) void welcomeEmail(user.name, user.email).catch(() => {});

    res.status(200).json({
      id: user._id,
      name: user.name,
      email: user.email,
      avatar: user.avatar,
      message: 'Google Login Successful',
      token,
      role: user.role,
      plan: resolveEffectivePlanId(user),
      personalizations: user.personalizations,
    });
  } catch (err) {
    console.error('[google]', err.message);
    fail(res, 400, 'Google Authentication Failed');
  }
});

/* ---------- POST /apple ---------- */
router.post('/apple', async (req, res) => {
  try {
    const identityToken = String(
      req.body?.identityToken || req.body?.id_token || req.body?.token || ''
    ).trim();
    if (!identityToken) {
      return fail(res, 400, 'Missing Apple identityToken');
    }

    let verified;
    try {
      verified = await verifyAppleIdentityToken(identityToken);
    } catch (verifyErr) {
      console.warn('[apple] token verification failed:', verifyErr.message);
      return fail(res, 401, 'Invalid or expired Apple identity token');
    }

    const appleId = String(verified.sub || '').trim();
    const isAppleEmailVerified =
      verified.email_verified === true || verified.email_verified === 'true';
    // SECURITY: Never trust client-supplied req.body.email for account lookup/linking (prevents account takeover)
    const verifiedTokenEmail =
      verified.email && isAppleEmailVerified ? normEmail(verified.email) : '';
    const parsedName = parseAppleFullName(req.body?.fullName);

    let user = await User.findOne({ appleId });
    let isNew = false;

    if (!user && verifiedTokenEmail) {
      user = await User.findOne({ email: verifiedTokenEmail });
      if (user && !user.appleId) {
        user.appleId = appleId;
      }
      if (user && !user.emailVerifiedByProvider) {
        const now = new Date();
        user.password = crypto.randomBytes(16).toString('hex');
        user.passwordChangedAt = now;
        user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
        user.knownDevices.forEach((d) => {
          d.isActive = false;
          d.loggedOutAt = now;
        });
        user.markModified('knownDevices');
        user.emailVerifiedByProvider = true;
      }
    }

    if (!user) {
      isNew = true;
      const fallbackEmail = verifiedTokenEmail || `${appleId}@privaterelay.appleid.com`;
      const fallbackName =
        parsedName ||
        (fallbackEmail.includes('@') && !fallbackEmail.endsWith('@privaterelay.appleid.com')
          ? fallbackEmail.split('@')[0]
          : 'Apple User');

      user = await User.create({
        name: fallbackName,
        email: fallbackEmail,
        appleId,
        avatar: '/User.jpeg',
        isVerified: true,
        emailVerifiedByProvider: true,
        password: crypto.randomBytes(16).toString('hex'),
      });
    } else {
      if (user.isBlocked) return fail(res, 403, 'Your account has been blocked. Please contact support.');
      if (!user.appleId) user.appleId = appleId;
      if (verifiedTokenEmail) user.emailVerifiedByProvider = true;
      if (parsedName && (!user.name || user.name === 'Apple User')) {
        user.name = parsedName;
      }
    }

    const token = signToken(user, { fp: extractDeviceInfo(req).fingerprint });
    user.lastLogin = new Date();
    await recordDeviceAndNotify(user, req, { isSignup: isNew });
    await linkGuestSessionsToUser(user, req);
    void detectAndSaveUserLocation(user, req);
    if (isNew && user.email && !user.email.endsWith('@privaterelay.appleid.com')) {
      void welcomeEmail(user.name, user.email).catch(() => {});
    }

    return res.status(200).json({
      id: user._id,
      name: user.name,
      email: user.email,
      avatar: user.avatar,
      message: 'Apple Login Successful',
      token,
      role: user.role,
      plan: resolveEffectivePlanId(user),
      personalizations: user.personalizations,
    });
  } catch (err) {
    console.error('[apple]', err.message);
    return fail(res, 400, 'Apple Authentication Failed');
  }
});

/* ---------- GET /me ---------- */
router.get('/me', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return fail(res, 404, 'User not found');
    // Only record legacy header-based device when JWT does not carry a signed fingerprint
    if (!req.authTokenFp) {
      await recordDeviceAndNotify(user, req, { onlyIfNewDevice: true });
    }
    await touchActiveDevice(user, req);
    const eff = getEffectiveUsage(user);
    res.json({ ...user.toJSON(), plan: eff.planId, usageSummary: eff });
  } catch (err) {
    console.error('[me]', err);
    fail(res, 500, 'Server error during session verification');
  }
});

/* ---------- POST /logout ---------- */
router.post('/logout', verifyToken, async (req, res) => {
  try {
    const fp =
      String(req.body?.fingerprint || '').trim() ||
      String(req.authTokenFp || '').trim() ||
      extractDeviceInfo(req).fingerprint;
    const user = await User.findById(req.user.id);
    if (user && fp) await markDeviceLoggedOut(user, fp);
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    console.error('[logout]', err);
    fail(res, 500, 'Failed to log out');
  }
});

/* ---------- GET /sessions ---------- */
router.get('/sessions', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return fail(res, 404, 'User not found');
    const info = await touchActiveDevice(user, req);
    res.json({
      sessions: buildActiveSessionsList(user, info.fingerprint),
      currentFingerprint: info.fingerprint,
    });
  } catch (err) {
    console.error('[sessions]', err);
    fail(res, 500, 'Failed to load active sessions');
  }
});

/* ---------- DELETE /sessions/:fingerprint ---------- */
router.delete('/sessions/:fingerprint', verifyToken, async (req, res) => {
  try {
    const target = decodeURIComponent(req.params.fingerprint || '').trim();
    if (!target) return fail(res, 400, 'Device fingerprint is required');
    const user = await User.findById(req.user.id);
    if (!user) return fail(res, 404, 'User not found');
    await markDeviceLoggedOut(user, target);
    const current = req.authTokenFp || extractDeviceInfo(req).fingerprint;
    res.json({ success: true, sessions: buildActiveSessionsList(user, current), currentFingerprint: current });
  } catch (err) {
    console.error('[revoke]', err);
    fail(res, 500, 'Failed to revoke device session');
  }
});

/* ---------- POST /forgot-password ---------- */
router.post('/forgot-password', async (req, res) => {
  const email = normEmail(req.body.email);
  const ip = getClientIp(req);
  try {
    if (!email) return fail(res, 400, 'Email is required');
    if (!checkBurstLimit(`forgot:ip:${ip}`, 8) || !checkBurstLimit(`forgot:email:${email}`, 3)) {
      return fail(res, 429, 'Too many password reset requests. Please wait a minute and try again.');
    }

    const user = await User.findOne({ email }).select(
      '+resetPasswordOTP +resetPasswordOTPExpires +resetPasswordOTPAttempts'
    );
    // Generic response prevents email enumeration
    if (!user) {
      return res.json({ message: 'If an account exists with this email, a reset OTP has been sent.' });
    }

    const otp = generateOTP();
    user.resetPasswordOTP = hashOtp(email, otp);
    user.resetPasswordOTPExpires = new Date(Date.now() + 10 * 60 * 1000);
    user.resetPasswordOTPAttempts = 0;
    await user.save();

    try {
      await sendResetPasswordOTPEmail(user.email, user.name, otp);
    } catch (mailErr) {
      user.resetPasswordOTP = undefined;
      user.resetPasswordOTPExpires = undefined;
      user.resetPasswordOTPAttempts = 0;
      await user.save();
      return fail(res, 500, 'Email could not be sent');
    }
    res.json({ message: 'OTP Sent Successfully to your Email' });
  } catch (err) {
    console.error('[forgot]', err);
    fail(res, 500, 'Server error during forgot password');
  }
});

/* ---------- POST /verify-otp (check only) ---------- */
router.post('/verify-otp', async (req, res) => {
  try {
    const email = normEmail(req.body.email);
    const otp = String(req.body.otp || '').trim();
    const ip = getClientIp(req);
    if (!email || !otp) return fail(res, 400, 'Email and OTP are required');
    if (!checkBurstLimit(`verify_otp:ip:${ip}`, 10) || !checkBurstLimit(`verify_otp:email:${email}`, 6)) {
      return fail(res, 429, 'Too many OTP attempts. Please wait a minute and try again.');
    }

    const user = await User.findOne({ email }).select(
      '+resetPasswordOTP +resetPasswordOTPExpires +resetPasswordOTPAttempts'
    );
    if (
      !user ||
      !user.resetPasswordOTP ||
      !user.resetPasswordOTPExpires ||
      user.resetPasswordOTPExpires <= new Date()
    ) {
      return fail(res, 400, 'Invalid or expired OTP');
    }

    if (!matchesStoredOtp(user.resetPasswordOTP, email, otp)) {
      const nextAttempts = (Number(user.resetPasswordOTPAttempts) || 0) + 1;
      if (nextAttempts >= MAX_OTP_ATTEMPTS) {
        user.resetPasswordOTP = undefined;
        user.resetPasswordOTPExpires = undefined;
        user.resetPasswordOTPAttempts = 0;
      } else {
        user.resetPasswordOTPAttempts = nextAttempts;
      }
      await user.save().catch(() => {});
      return fail(res, 400, 'Invalid or expired OTP');
    }

    res.json({ message: 'OTP Verified Successfully' });
  } catch (err) {
    fail(res, 500, 'Server error during OTP verification');
  }
});

/* ---------- POST /verify-reset-otp ---------- */
router.post('/verify-reset-otp', async (req, res) => {
  try {
    const email = normEmail(req.body.email);
    const otp = String(req.body.otp || '').trim();
    const newPassword = String(req.body.newPassword || '');
    const ip = getClientIp(req);
    if (!email || !otp) return fail(res, 400, 'Email and OTP are required');
    if (newPassword.length < 6) return fail(res, 400, 'Password must be at least 6 characters');
    if (!checkBurstLimit(`reset_otp:ip:${ip}`, 10) || !checkBurstLimit(`reset_otp:email:${email}`, 6)) {
      return fail(res, 429, 'Too many OTP attempts. Please wait a minute and try again.');
    }

    const user = await User.findOne({ email }).select(
      '+resetPasswordOTP +resetPasswordOTPExpires +resetPasswordOTPAttempts'
    );
    if (
      !user ||
      !user.resetPasswordOTP ||
      !user.resetPasswordOTPExpires ||
      user.resetPasswordOTPExpires <= new Date()
    ) {
      return fail(res, 400, 'Invalid or expired OTP');
    }

    if (!matchesStoredOtp(user.resetPasswordOTP, email, otp)) {
      const nextAttempts = (Number(user.resetPasswordOTPAttempts) || 0) + 1;
      if (nextAttempts >= MAX_OTP_ATTEMPTS) {
        user.resetPasswordOTP = undefined;
        user.resetPasswordOTPExpires = undefined;
        user.resetPasswordOTPAttempts = 0;
      } else {
        user.resetPasswordOTPAttempts = nextAttempts;
      }
      await user.save().catch(() => {});
      return fail(res, 400, 'Invalid or expired OTP');
    }

    user.password = await bcrypt.hash(newPassword, await bcrypt.genSalt(10));
    user.passwordChangedAt = new Date();
    user.emailVerifiedByProvider = true;
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    user.knownDevices.forEach((d) => {
      d.isActive = false;
      d.loggedOutAt = user.passwordChangedAt;
    });
    user.markModified('knownDevices');
    user.resetPasswordOTP = undefined;
    user.resetPasswordOTPExpires = undefined;
    user.resetPasswordOTPAttempts = 0;
    await user.save();
    void sendPasswordResetSuccessEmail(user.email, user.name).catch(() => {});
    res.json({ message: 'Password Reset Successfully' });
  } catch (err) {
    console.error('[verify-reset-otp]', err);
    fail(res, 500, 'Server error during password reset');
  }
});

/* ---------- POST /reset-password/:token (legacy link flow) ---------- */
router.post('/reset-password/:token', async (req, res) => {
  try {
    const password = String(req.body.password || req.body.newPassword || '');
    const confirm = String(req.body.confirmPassword ?? password);
    const hash = crypto.createHash('sha256').update(req.params.token).digest('hex');
    const user = await User.findOne({
      resetPasswordToken: hash,
      resetPasswordExpires: { $gt: new Date() },
    }).select('+resetPasswordToken +resetPasswordExpires');
    if (!user) return fail(res, 400, 'Invalid or expired token');
    if (password !== confirm) return fail(res, 400, 'Passwords do not match');
    if (password.length < 6) return fail(res, 400, 'Password must be at least 6 characters');

    user.password = await bcrypt.hash(password, await bcrypt.genSalt(10));
    user.passwordChangedAt = new Date();
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    user.knownDevices.forEach((d) => {
      d.isActive = false;
      d.loggedOutAt = user.passwordChangedAt;
    });
    user.markModified('knownDevices');
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();
    void sendPasswordResetSuccessEmail(user.email, user.name).catch(() => {});
    res.json({ message: 'Password Updated Successfully' });
  } catch (err) {
    fail(res, 500, 'Server error during reset password');
  }
});

/* ---------- POST /change-password ---------- */
router.post('/change-password', verifyToken, async (req, res) => {
  try {
    const currentPassword = req.body.currentPassword;
    const newPassword = String(req.body.newPassword || '');
    if (newPassword.length < 6) return fail(res, 400, 'New password must be at least 6 characters');

    const user = await User.findById(req.user.id);
    if (!user) return fail(res, 404, 'User not found');

    // Google-created accounts hold a random placeholder password nobody knows; they may set one
    // without the current password. Everyone else must supply it.
    if (currentPassword) {
      if (!(await bcrypt.compare(String(currentPassword), user.password))) {
        return fail(res, 400, 'Current password is incorrect');
      }
    } else if (user.password.length >= 50) {
      // bcrypt hashes are 60 chars; placeholders are 32 hex chars
      return fail(res, 400, 'Current password is required');
    }

    user.password = await bcrypt.hash(newPassword, await bcrypt.genSalt(10));
    user.passwordChangedAt = new Date();
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    user.knownDevices.forEach((d) => {
      d.isActive = false;
      d.loggedOutAt = user.passwordChangedAt;
    });
    user.markModified('knownDevices');
    await user.save();
    void sendPasswordResetSuccessEmail(user.email, user.name).catch(() => {});
    res.json({ message: 'Password changed successfully' });
  } catch (err) {
    console.error('[change-password]', err);
    fail(res, 500, 'Failed to change password');
  }
});

export default router;

