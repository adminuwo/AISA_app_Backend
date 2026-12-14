import dns from 'dns';
import mongoose from 'mongoose';
import { env } from './env.js';

mongoose.set('bufferCommands', false);

const MONGO_OPTIONS = {
  serverSelectionTimeoutMS: 10000,
  socketTimeoutMS: 30000,
  connectTimeoutMS: 10000,
  family: 4,
};

export const marketplaceConn =
  env.MARKETPLACE_MONGO_URI && env.MARKETPLACE_MONGO_URI !== env.MONGO_URI
    ? mongoose.createConnection()
    : null;

async function connectWithDnsFallback(connectFn) {
  try {
    return await connectFn();
  } catch (err) {
    // Fallback to public DNS when local ISP/Windows resolver refuses SRV lookups
    if (err?.code === 'ECONNREFUSED' || /querySrv/i.test(err?.message || '')) {
      dns.setServers(['8.8.8.8', '8.8.4.4']);
      return await connectFn();
    }
    throw err;
  }
}

export async function connectMarketplaceDB() {
  if (!marketplaceConn || !env.MARKETPLACE_MONGO_URI) return;
  if (marketplaceConn.readyState === 1) return;
  await connectWithDnsFallback(() => marketplaceConn.openUri(env.MARKETPLACE_MONGO_URI, MONGO_OPTIONS));
  console.log(`✅ Marketplace MongoDB connected (${marketplaceConn.name})`);
}

export async function connectDB() {
  if (!env.MONGO_URI) {
    throw new Error('MONGODB_ATLAS_URI is not set');
  }

  const tasks = [
    connectWithDnsFallback(() => mongoose.connect(env.MONGO_URI, MONGO_OPTIONS)).then(() => {
      console.log(`✅ MongoDB connected (${mongoose.connection.name})`);
    }),
  ];

  if (marketplaceConn) {
    tasks.push(
      connectMarketplaceDB().catch((err) => {
        console.warn('⚠️  Marketplace MongoDB connection failed:', err.message);
      })
    );
  }

  await Promise.all(tasks);
}

export const isDbReady = () => mongoose.connection.readyState === 1;
export const isMarketplaceDbReady = () =>
  marketplaceConn ? marketplaceConn.readyState === 1 : isDbReady();

