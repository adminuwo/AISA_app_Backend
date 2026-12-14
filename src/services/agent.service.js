import { env } from '../config/env.js';
import {
  ensureAzureDelegationKey,
  resolveStorageBlobPath,
  signBlobUrlIfReady,
} from './azureBlob.service.js';

const DEFAULT_AVATAR = '/logo/Logo.png';

function normalizeAvatarUrl(url) {
  let u = String(url || '').trim();
  if (!u || u.startsWith('data:') || u.length > 2048) return DEFAULT_AVATAR;
  if (u === '/AGENTS_IMG/default.png') return DEFAULT_AVATAR;
  const drive = /drive\.google\.com\/file\/d\/([^/]+)/.exec(u);
  if (drive) u = `https://lh3.googleusercontent.com/d/${drive[1]}`;
  return u;
}

const normalizeStatus = (s) => {
  const v = String(s || '').trim().toLowerCase();
  if (!v || v === 'live' || v === 'published') return 'Live';
  if (v === 'active') return 'active';
  if (v === 'upcoming') return 'Upcoming';
  return s;
};

const normalizeReview = (s) => {
  const v = String(s || '').trim().toLowerCase();
  return !v || v === 'approved' ? 'Approved' : s;
};

/** Shape every agent the same way the app expects (avatar as URL string + avatarMeta). */
export function normalizeAgent(agent) {
  if (!agent) return agent;
  const a = typeof agent.toObject === 'function' ? agent.toObject() : { ...agent };
  const rawAvatar = a.avatar;
  const meta =
    rawAvatar && typeof rawAvatar === 'object'
      ? rawAvatar
      : { url: typeof rawAvatar === 'string' ? rawAvatar : '' };
  const rawUrl = normalizeAvatarUrl(meta.url || a.logo);
  const blobPath = resolveStorageBlobPath(meta.storagePath, rawUrl);
  const signedUrl = signBlobUrlIfReady(blobPath);
  const url = signedUrl || rawUrl;

  return {
    ...a,
    id: String(a._id),
    agentName: a.agentName || a.name || 'Untitled Agent',
    description: a.description || '',
    category: a.category || 'general',
    avatar: url,
    avatarMeta: {
      url,
      storagePath: meta.storagePath || blobPath || '',
      uploadedAt: meta.uploadedAt || null,
      signed: Boolean(signedUrl),
      signedUrlExpiresInSeconds: signedUrl ? env.AZURE_BLOB_SIGNED_URL_TTL_SECONDS : null,
    },
    status: normalizeStatus(a.status),
    reviewStatus: normalizeReview(a.reviewStatus),
    visibility: a.visibility || 'public',
    rating: Number(a.rating) || 0,
    usageCount: Number(a.usageCount) || 0,
  };
}

export async function normalizeAgents(agents) {
  await ensureAzureDelegationKey();
  return (agents || []).map(normalizeAgent);
}

export async function normalizeAgentWithSas(agent) {
  await ensureAzureDelegationKey();
  return normalizeAgent(agent);
}

