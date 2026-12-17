import User from '../models/User.js';
import { env } from '../config/env.js';
import { isDbReady } from '../config/db.js';
import { isValidId } from '../utils/helpers.js';
import { verifyJwt } from '../utils/jwt.js';

function readToken(req) {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const t = bearer;
  return t && t !== 'undefined' && t !== 'null' ? t : '';
}

/** Returns { user } on success or { status, message } on failure. */
async function authenticate(req) {
  const token = readToken(req);
  if (!token) return { status: 401, message: 'No token provided. Please log in.' };
  if (!env.JWT_SECRET || env.JWT_SECRET === 'fallback_secret') {
    return { status: 500, message: 'Server authentication configuration error' };
  }

  let decoded;
  try {
    decoded = verifyJwt(token);
  } catch {
    return { status: 401, message: 'Invalid or expired token' };
  }
  if (!isDbReady()) return { status: 503, message: 'Authentication service temporarily unavailable' };

  const userId = decoded.id || decoded.userId || decoded._id;
  if (!isValidId(userId)) return { status: 401, message: 'Invalid token subject' };

  const user = await User.findById(userId).select('-password').maxTimeMS(5000);
  if (!user) return { status: 401, message: 'User not found' };
  if (user.isBlocked) return { status: 403, message: 'Your account has been blocked. Contact support.' };

  if (typeof decoded.tv === 'number' && decoded.tv !== Number(user.tokenVersion || 0)) {
    return { status: 401, message: 'Session has been invalidated. Please log in again.' };
  }

  if (user.passwordChangedAt && decoded.iat) {
    const changedMs = new Date(user.passwordChangedAt).getTime();
    if (decoded.iat * 1000 < changedMs - 1000) {
      return { status: 401, message: 'Password was changed. Please log in again.' };
    }
  }

  // SECURITY: Prefer the cryptographically signed `decoded.fp` inside the JWT so stripping or spoofing X-Device-Fingerprint cannot bypass logout/device revocation
  const boundFp = String(decoded.fp || '').trim();
  const headerFp = String(req.headers['x-device-fingerprint'] || '').trim();
  const fpToCheck = boundFp || headerFp;
  if (fpToCheck) {
    const device = user.knownDevices.find((d) => d.fingerprint === fpToCheck);
    if (device && device.isActive === false) {
      const revokedAt = new Date(device.loggedOutAt || device.lastSeen || 0).getTime();
      if (!decoded.iat || decoded.iat * 1000 <= revokedAt + 1000) {
        return { status: 401, message: 'Session has been logged out on this device.' };
      }
    }
    // Allowlist check for signed-fp tokens: if the device was evicted/removed from knownDevices, never resurrect its JWT
    if (boundFp && !device && user.knownDevices.length > 0) {
      return { status: 401, message: 'Session is no longer active on this device. Please log in again.' };
    }
  }

  req.authTokenFp = boundFp;
  req.authUserDoc = user;
  req.user = {
    ...user.toObject(),
    id: user._id.toString(),
    _id: user._id,
    email: user.email,
    role: user.role,
  };
  return { user: req.user };
}

export async function verifyToken(req, res, next) {
  try {
    const r = await authenticate(req);
    if (r.status) return res.status(r.status).json({ success: false, message: r.message, error: r.message });
    next();
  } catch (err) {
    next(err);
  }
}

export async function optionalVerifyToken(req, _res, next) {
  try {
    const r = await authenticate(req);
    if (r.status) req.user = null;
  } catch {
    req.user = null;
  }
  next();
}

