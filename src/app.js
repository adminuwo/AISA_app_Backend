import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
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
app.set('trust proxy', 1);

// Native mobile requests carry no Origin header and are always allowed; browsers are allowed too.
app.use(
  cors({
    origin: true,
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

