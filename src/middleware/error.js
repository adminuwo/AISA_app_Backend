import { isDbReady } from '../config/db.js';
import { isProd } from '../config/env.js';

export function requireDb(_req, res, next) {
  if (!isDbReady()) {
    return res
      .status(503)
      .json({ success: false, error: 'Database unavailable. Please try again shortly.' });
  }
  next();
}

export function notFound(req, res) {
  res.status(404).json({ success: false, error: `Route not found: ${req.method} ${req.originalUrl}` });
}

// Always include `error` + `message` so the mobile client's error parser finds a message.
export function errorHandler(err, _req, res, _next) {
  let status = err.statusCode || err.status || 500;
  let message = err.message || 'Something went wrong!';
  if (err.type === 'entity.too.large') {
    status = 413;
    message = 'Payload too large';
  }
  if (status >= 500) {
    console.error(err.stack || err);
    if (isProd) {
      message = 'Internal server error. Please try again shortly.';
    }
  }
  res.status(status).json({
    success: false,
    error: message,
    message,
    ...(!isProd && err.details ? { details: err.details } : {}),
  });
}

