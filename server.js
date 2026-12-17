import mongoose from 'mongoose';
import app from './src/app.js';
import { env } from './src/config/env.js';
import { connectDB } from './src/config/db.js';

if (!env.JWT_SECRET || env.JWT_SECRET === 'fallback_secret') {
  console.error('❌ JWT_SECRET is missing (or insecure). Set it in .env');
  process.exit(1);
}

const server = app.listen(env.PORT, '0.0.0.0', () => {
  console.log(`✅ AI Mall backend listening on port ${env.PORT}`);
});
// Keep-alive slightly above Azure Container Apps / Cloudflare 60s idle timeout to prevent 502 races
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

connectDB().catch((err) => {
  console.error('⚠️  MongoDB connection failed:', err.message);
  console.error('   API routes will answer 503 until the database is reachable. Restart after fixing MONGODB_ATLAS_URI.');
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] Received ${signal}. Closing HTTP server and database connections...`);
  const forceTimer = setTimeout(() => {
    console.error('[server] Graceful shutdown timed out after 10s. Exiting.');
    process.exit(1);
  }, 10_000);
  forceTimer.unref();

  server.close(async () => {
    try {
      await mongoose.disconnect();
    } catch (err) {
      console.warn('[server] Error disconnecting mongoose:', err?.message || err);
    }
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  console.error('[server] Unhandled Promise Rejection:', reason instanceof Error ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[server] Uncaught Exception:', err?.stack || err);
  gracefulShutdown('uncaughtException');
});

