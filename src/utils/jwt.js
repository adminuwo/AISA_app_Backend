import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export function assertJwtConfigured() {
  if (!env.JWT_SECRET || env.JWT_SECRET === 'fallback_secret') {
    throw new Error('JWT_SECRET is not configured');
  }
}

export function signToken(user, { fp = '' } = {}) {
  assertJwtConfigured();
  const boundFp = String(fp || '').trim();
  return jwt.sign(
    {
      id: String(user._id),
      email: user.email,
      name: user.name,
      role: user.role,
      tv: Number(user.tokenVersion || 0),
      ...(boundFp ? { fp: boundFp } : {}),
      jti: crypto.randomBytes(12).toString('hex'),
    },
    env.JWT_SECRET,
    { expiresIn: env.TOKEN_EX }
  );
}

export function verifyJwt(token) {
  return jwt.verify(token, env.JWT_SECRET);
}

