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
  const url = normalizeAvatarUrl(meta.url || a.logo);
  return {
    ...a,
    id: String(a._id),
    agentName: a.agentName || a.name || 'Untitled Agent',
    description: a.description || '',
    category: a.category || 'general',
    avatar: url,
    avatarMeta: {
      url,
      storagePath: meta.storagePath || '',
      uploadedAt: meta.uploadedAt || null,
      signed: false,
      signedUrlExpiresInSeconds: null,
    },
    status: normalizeStatus(a.status),
    reviewStatus: normalizeReview(a.reviewStatus),
    visibility: a.visibility || 'public',
    rating: Number(a.rating) || 0,
    usageCount: Number(a.usageCount) || 0,
  };
}

