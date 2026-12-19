import dotenv from 'dotenv';

dotenv.config();

const clean = (v) => (typeof v === 'string' ? v.trim() : v);

export const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: Number(process.env.PORT) || 8080,
  PUBLIC_BASE_URL: (clean(process.env.PUBLIC_BASE_URL) || '').replace(/\/+$/, ''),
  MONGO_URI: clean(process.env.MONGODB_ATLAS_URI) || clean(process.env.MONGODB_URI) || '',
  MARKETPLACE_MONGO_URI:
    clean(process.env.MARKETPLACE_MONGODB_URI) ||
    clean(process.env.MONGODB_ATLAS_URI) ||
    clean(process.env.MONGODB_URI) ||
    '',
  JWT_SECRET: clean(process.env.JWT_SECRET) || '',
  TOKEN_EX: clean(process.env.TOKEN_EX) || '7d',
  GOOGLE_CLIENT_ID:
    clean(process.env.GOOGLE_CLIENT_ID) ||
    '743928421487-11ekdipsot3ai7elrfq6j90t2qiiu37f.apps.googleusercontent.com',
  GOOGLE_MOBILE_WEB_CLIENT_ID:
    clean(process.env.GOOGLE_MOBILE_WEB_CLIENT_ID) ||
    '743928421487-4k3rngu52s9ts2mpr032ladvu72v6ll7.apps.googleusercontent.com',
  GOOGLE_ANDROID_CLIENT_ID:
    clean(process.env.GOOGLE_ANDROID_CLIENT_ID) ||
    '743928421487-d89abeillet67mq7eop2si1kdubse56k.apps.googleusercontent.com',
  GOOGLE_ANDROID_DEV_CLIENT_ID:
    clean(process.env.GOOGLE_ANDROID_DEV_CLIENT_ID) ||
    '743928421487-drob9n4untcogtn5v1ukp6lk3k5rid29.apps.googleusercontent.com',
  GOOGLE_IOS_CLIENT_ID:
    clean(process.env.GOOGLE_IOS_CLIENT_ID) ||
    '743928421487-4utskc77u0k0sv6bjphfnp163ngboubh.apps.googleusercontent.com',
  OPENAI_API_KEY: clean(process.env.OPENAI_API_KEY) || '',
  OPENAI_MODEL: clean(process.env.OPENAI_MODEL) || 'gpt-4o-mini',
  OPENAI_TRANSCRIBE_MODEL: clean(process.env.OPENAI_TRANSCRIBE_MODEL) || 'gpt-4o-transcribe',
  RESEND_API_KEY: clean(process.env.RESEND_API_KEY) || '',
  EMAIL: clean(process.env.EMAIL) || 'verification@ai-mall.in',
  EMAIL_PASS_KEY: clean(process.env.EMAIL_PASS_KEY) || '',
  SUPPORT_EMAIL: clean(process.env.SUPPORT_EMAIL) || 'ai.mall@uwo24.com',
  FEEDBACK_EMAIL: clean(process.env.FEEDBACK_EMAIL) || '',
  FRONTEND_URL: clean(process.env.FRONTEND_URL) || 'https://aimall24.com',
  CLOUDINARY_CLOUD_NAME: clean(process.env.CLOUDINARY_CLOUD_NAME) || '',
  CLOUDINARY_API_KEY: clean(process.env.CLOUDINARY_API_KEY) || '',
  CLOUDINARY_API_SECRET: clean(process.env.CLOUDINARY_API_SECRET) || '',
  AZURE_STORAGE_ACCOUNT_NAME: clean(process.env.AZURE_STORAGE_ACCOUNT_NAME) || '',
  AZURE_STORAGE_CONTAINER_NAME: clean(process.env.AZURE_STORAGE_CONTAINER_NAME) || 'aisa-objects',
  AZURE_BLOB_ENABLED:
    String(process.env.AZURE_BLOB_ENABLED || '').toLowerCase() !== 'false' &&
    Boolean(clean(process.env.AZURE_STORAGE_ACCOUNT_NAME)),
  AZURE_BLOB_SIGNED_URL_ENABLED:
    String(process.env.AZURE_BLOB_SIGNED_URL_ENABLED || '').toLowerCase() !== 'false',
  AZURE_BLOB_SIGNED_URL_TTL_SECONDS: Math.max(
    Number.parseInt(process.env.AZURE_BLOB_SIGNED_URL_TTL_SECONDS || '3600', 10) || 3600,
    60
  ),
  AZURE_SPEECH_KEY: clean(process.env.AZURE_SPEECH_KEY) || '',
  AZURE_SPEECH_REGION: clean(process.env.AZURE_SPEECH_REGION) || 'centralindia',
  RAZORPAY_KEY_ID: clean(process.env.RAZORPAY_KEY_ID) || '',
  RAZORPAY_KEY_SECRET: clean(process.env.RAZORPAY_KEY_SECRET) || '',
  RAZORPAY_WEBHOOK_SECRET: clean(process.env.RAZORPAY_WEBHOOK_SECRET) || '',
  APPLE_SHARED_SECRET: clean(process.env.APPLE_SHARED_SECRET) || '',
  APPLE_BUNDLE_ID: clean(process.env.APPLE_BUNDLE_ID) || 'com.uwo.aisa',
  TAVILY_API_KEY: clean(process.env.TAVILY_API_KEY) || '',
  SEARXNG_URL: (clean(process.env.SEARXNG_URL) || '').replace(/\/+$/, ''),
  WEATHERAPI_KEY: clean(process.env.WEATHERAPI_KEY) || '',
  OPEN_METEO_API_KEY: clean(process.env.OPEN_METEO_API_KEY) || '',
  COINGECKO_API_KEY: clean(process.env.COINGECKO_API_KEY) || '',
  MONGO_MAX_POOL_SIZE: Math.max(5, Math.min(100, Number.parseInt(process.env.MONGO_MAX_POOL_SIZE || '25', 10) || 25)),
  UPSTASH_REDIS_REST_URL: (clean(process.env.UPSTASH_REDIS_REST_URL) || '').replace(/\/+$/, ''),
  UPSTASH_REDIS_REST_TOKEN: clean(process.env.UPSTASH_REDIS_REST_TOKEN) || '',
  UNIFIED_DASHBOARD_URL: (
    clean(process.env.UNIFIED_DASHBOARD_URL) ||
    clean(process.env.UNIFIED_BACKEND_URL) ||
    ''
  )
    .replace(/^htttps:\/\//i, 'https://')
    .replace(/\/+$/, ''),
  UNIFIED_APP_KEY: clean(process.env.UNIFIED_APP_KEY) || '',
};

export const isProd = env.NODE_ENV === 'production';

