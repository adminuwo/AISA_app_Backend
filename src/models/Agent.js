import mongoose from 'mongoose';
import { marketplaceConn } from '../config/db.js';

const s = (def = '') => ({ type: String, default: def });

// Collection name stays `agents`, schema is compatible with the old backend.
const agentSchema = new mongoose.Schema(
  {
    agentName: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: s(),
    category: { type: String, required: true, default: 'general' },
    platform: { type: String, enum: ['AI-MALL', 'A-SERIES', 'BOTH'], default: 'AI-MALL' },
    avatar: {
      type: mongoose.Schema.Types.Mixed, // object {url,...} or legacy string
      default: () => ({ url: '/logo/Logo.png', storagePath: '', uploadedAt: null }),
    },
    url: s(),
    playStoreUrl: s(),
    appStoreUrl: s(),
    vendor: {
      vendorId: s(),
      vendorName: s(),
      dashboardUrl: s(),
      authType: s(),
    },
    pricing: { type: { type: String, default: '' }, plans: { type: Array, default: [] } },
    access: {
      redirectType: s(),
      redirectUrl: s(),
      tokenPayload: { type: Array, default: [] },
    },
    status: {
      type: String,
      enum: ['Live', 'Inactive', 'Coming Soon', 'active', 'inactive'],
      default: 'Inactive',
    },
    visibility: { type: String, enum: ['public', 'private'], default: 'public' },
    rating: { type: Number, default: 0 },
    usageCount: { type: Number, default: 0 },
    reviewStatus: {
      type: String,
      enum: ['Draft', 'Pending Review', 'Approved', 'Rejected'],
      default: 'Draft',
    },
    deletionStatus: { type: String, enum: ['None', 'Pending'], default: 'None' },
    rejectionReason: s(),
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    isDeleted: { type: Boolean, default: false },
    subcategory: s(),
    logo: s(),
    banner: s(),
    prompt: s(),
    welcomeMessage: s(),
    knowledgeBaseUrl: s(),
    website: s(),
    email: s(),
    phone: s(),
    industry: s(),
    tags: { type: Array, default: [] },
    version: s('1.0.0'),
    language: s('en'),
    source: { type: String, enum: ['manual', 'google_sheet'], default: 'manual' },
    sheetId: s(),
    spreadsheetUrl: s(),
    sheetRowId: s(),
    lastModifiedHash: s(),
    lastSyncedAt: { type: Date, default: null },
    featured: { type: Boolean },
  },
  { timestamps: true, strict: false }
);

const targetConn = marketplaceConn || mongoose;
export default targetConn.models.Agent || targetConn.model('Agent', agentSchema, 'agents');

