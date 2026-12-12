import app from './src/app.js';
import { env } from './src/config/env.js';
import { connectDB } from './src/config/db.js';

if (!env.JWT_SECRET || env.JWT_SECRET === 'fallback_secret') {
  console.error('❌ JWT_SECRET is missing (or insecure). Set it in .env');
  process.exit(1);
}

app.listen(env.PORT, '0.0.0.0', () => {
  console.log(`✅ AI Mall backend listening on port ${env.PORT}`);
});

connectDB().catch((err) => {
  console.error('⚠️  MongoDB connection failed:', err.message);
  console.error('   API routes will answer 503 until the database is reachable. Restart after fixing MONGODB_ATLAS_URI.');
});

