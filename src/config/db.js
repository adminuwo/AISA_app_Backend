import mongoose from 'mongoose';
import { env } from './env.js';

mongoose.set('bufferCommands', false);

export async function connectDB() {
  if (!env.MONGO_URI) {
    throw new Error('MONGODB_ATLAS_URI is not set');
  }
  await mongoose.connect(env.MONGO_URI, {
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 30000,
    connectTimeoutMS: 10000,
    family: 4,
  });
  console.log(`✅ MongoDB connected (${mongoose.connection.name})`);
}

export const isDbReady = () => mongoose.connection.readyState === 1;

