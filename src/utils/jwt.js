import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export function assertJwtConfigured() {
  if (!env.JWT_SECRET || env.JWT_SECRET === 'fallback_secret') {
    throw new Error('JWT_SECRET is not configured');
  }
}

export function signToken(user) {
  assertJwtConfigured();
  return jwt.sign(
    { id: String(user._id), email: user.email, name: user.name, role: user.role },
    env.JWT_SECRET,
    { expiresIn: env.TOKEN_EX }
  );
}

export function verifyJwt(token) {
  return jwt.verify(token, env.JWT_SECRET);
}

