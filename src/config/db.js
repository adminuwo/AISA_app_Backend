import dns from 'dns';
import mongoose from 'mongoose';
import { env } from './env.js';

mongoose.set('bufferCommands', false);

export const marketplaceConn = mongoose.createConnection();

async function connectWithDnsFallback(connectFn) {
  try {
    return await connectFn();
  } catch (err) {
    if (err?.code === 'ECONNREFUSED' || /querySrv/i.test(err?.message || '')) {
      dns.setServers(['8.8.8.8', '8.8.4.4']);
      return await connectFn();
    }
    throw err;
  }
}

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
  await connectWithDnsFallback(() => mongoose.connect(env.MONGO_URI, opts));
  console.log(`✅ Primary MongoDB connected (${mongoose.connection.name})`);

  if (env.MARKETPLACE_MONGO_URI) {
    await connectWithDnsFallback(() => marketplaceConn.openUri(env.MARKETPLACE_MONGO_URI, opts));
    console.log(`✅ Marketplace MongoDB connected (${marketplaceConn.name})`);
  }
}

export const isDbReady = () => mongoose.connection.readyState === 1;
