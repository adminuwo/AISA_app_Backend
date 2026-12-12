import mongoose from 'mongoose';
import { env } from './env.js';

mongoose.set('bufferCommands', false);

export const marketplaceConn = mongoose.createConnection();

export async function connectDB() {
  if (!env.MONGO_URI) {
    throw new Error('MONGODB_ATLAS_URI is not set');
  }
  const opts = {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 30000,
    connectTimeoutMS: 10000,
    family: 4,
  };
  await mongoose.connect(env.MONGO_URI, opts);
  console.log(`✅ Primary MongoDB connected (${mongoose.connection.name})`);

  if (env.MARKETPLACE_MONGO_URI) {
    await marketplaceConn.openUri(env.MARKETPLACE_MONGO_URI, opts);
    console.log(`✅ Marketplace MongoDB connected (${marketplaceConn.name})`);
  }
}

export const isDbReady = () => mongoose.connection.readyState === 1;
