import express from 'express';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { env, isProd } from './config/env.js';
import { requireDb, notFound, errorHandler } from './middleware/error.js';
import authRoutes from './routes/auth.routes.js';
import emailVerificationRoutes from './routes/emailVerification.routes.js';
import userRoutes from './routes/user.routes.js';
import chatRoutes from './routes/chat.routes.js';
import voiceRoutes from './routes/voice.routes.js';
import agentRoutes from './routes/agents.routes.js';
import notificationRoutes from './routes/notifications.routes.js';
import reminderRoutes from './routes/reminders.routes.js';
import personalTaskRoutes from './routes/personalTasks.routes.js';
import supportRoutes from './routes/support.routes.js';
import feedbackRoutes from './routes/feedback.routes.js';
import billingRoutes from './routes/billing.routes.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Global security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

const ALLOWED_ORIGINS = new Set(
  [
    'https://aisa24.com',
    'https://www.aisa24.com',
    'https://api.aisa24.com',
    'https://aimall24.com',
    'https://www.aimall24.com',
    env.FRONTEND_URL,
    env.PUBLIC_BASE_URL,
  ]
    .map((u) => String(u || '').trim().replace(/\/+$/, ''))
    .filter(Boolean)
);

function isOriginAllowed(origin) {
  if (!origin) return true; // Native iOS/Android apps and server-to-server webhooks omit Origin
  const normalized = String(origin).trim().replace(/\/+$/, '');
  if (ALLOWED_ORIGINS.has(normalized)) return true;
  if (!isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) {
    return true;
  }
  return false;
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Device-Fingerprint', 'X-Device-Label', 'Accept'],
  })
);
app.use(
  express.json({
    limit: '50mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Log every request, user action, warning (4xx), and error (5xx)
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    const status = res.statusCode;
    const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
    const who = req.user?.email || req.headers['x-device-fingerprint'] || 'anon';
    const safeUrl = String(req.originalUrl || '').replace(/([?&]token)=[^&]+/gi, '$1=[REDACTED]');
    console.log(`[${new Date().toISOString()}] [${level}] ${req.method} ${safeUrl} -> ${status} (${ms}ms) [${who}]`);
  });
  next();
});

app.get('/', (_req, res) => res.send('AI Mall standalone backend is running'));
app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'aimall-backend' }));

app.use(
  '/api',
  rateLimit({
    windowMs: 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too Many Requests', message: 'Too many requests, please slow down.' },
  })
);
app.use('/api', requireDb);

app.use('/api/auth', authRoutes);
app.use('/api/email_varification', emailVerificationRoutes);
app.use('/api/user', userRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/voice', voiceRoutes);
app.use('/api/agents', agentRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/reminders', reminderRoutes);
app.use('/api/personal-assistant', personalTaskRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/billing', billingRoutes);

app.use(notFound);
app.use(errorHandler);

export default app;

