import crypto from 'crypto';
import { Router } from 'express';
import User, { USER_SAFE_SELECT } from '../models/User.js';
import ChatSession from '../models/ChatSession.js';
import Notification from '../models/Notification.js';
import Reminder from '../models/Reminder.js';
import PersonalTask from '../models/PersonalTask.js';
import { verifyToken } from '../middleware/auth.js';
import { storeUserAvatar } from '../services/avatar.service.js';
import { deleteBlobsByPaths } from '../services/azureBlob.service.js';
import { sendAccountDeletedEmail } from '../services/email.service.js';
import { getPlanConfig } from '../config/plans.js';
import { getEffectiveUsage, resolveEffectivePlanId } from '../services/usage.service.js';
import { normEmail } from '../utils/helpers.js';

const router = Router();
router.use(verifyToken);

const COMPANY_TYPES = ['Startup', 'SME', 'Enterprise', 'Individual / Freelancer'];
const msg = (res, status, m) => res.status(status).json({ msg: m, error: m, message: m });

/* GET /profile (and GET /) */
const getProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(USER_SAFE_SELECT);
    if (!user) return msg(res, 404, 'User not found');
    const eff = getEffectiveUsage(user);
    res.json({ ...user.toJSON(), plan: eff.planId, usageSummary: eff });
  } catch {
    msg(res, 500, 'Something went wrong');
  }
};
router.get('/profile', getProfile);
router.get('/', getProfile);

/* PUT /profile */
router.put('/profile', async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return msg(res, 404, 'User not found');
    const b = req.body || {};

    if (b.name && String(b.name).trim()) user.name = String(b.name).trim();
    if (b.email && String(b.email).trim()) {
      const email = normEmail(b.email);
      if (email !== user.email) {
        return msg(
          res,
          400,
          'Direct email changes are disabled for security. Please contact support to change your verified email.'
        );
      }
    }
    if (b.avatar !== undefined) {
      const av = String(b.avatar || '').trim();
      const isSafeAvatar =
        av === '' ||
        av === '/User.jpeg' ||
        av.startsWith('https://') ||
        (av.startsWith('data:image/') && av.length <= 512 * 1024);
      if (!isSafeAvatar) {
        return msg(res, 400, 'Invalid avatar URL or image data');
      }
      user.avatar = av || '/User.jpeg';
    }
    if (b.bio !== undefined) user.bio = b.bio;
    if (b.description !== undefined) user.description = b.description;
    if (b.companyName) user.companyName = b.companyName;
    if (b.companyType && COMPANY_TYPES.includes(b.companyType)) user.companyType = b.companyType;
    if (b.settings && typeof b.settings === 'object') {
      for (const k of ['country', 'theme', 'timezone', 'currency']) {
        if (b.settings[k] !== undefined) user.set(`profile.settings.${k}`, b.settings[k]);
      }
    }
    if (b.notifications && typeof b.notifications === 'object') {
      for (const k of ['email', 'push']) {
        if (typeof b.notifications[k] === 'boolean') user.set(`profile.notifications.${k}`, b.notifications[k]);
      }
    }
    await user.save();
    res.json(await User.findById(user._id).select(USER_SAFE_SELECT));
  } catch (err) {
    console.error('[user.profile.put]', err);
    msg(res, 500, 'Something went wrong');
  }
});

/* POST /avatar  { imageBase64 } */
router.post('/avatar', async (req, res) => {
  try {
    const { imageBase64 } = req.body || {};
    if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required', message: 'imageBase64 is required' });
    const avatar = await storeUserAvatar(imageBase64, req.user.id);
    const user = await User.findByIdAndUpdate(req.user.id, { avatar }, { new: true }).select(USER_SAFE_SELECT);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    res.json({ avatar, user });
  } catch (err) {
    console.error('[user.avatar]', err);
    res.status(500).json({ error: 'Failed to upload profile photo', message: 'Failed to upload profile photo' });
  }
});

/* DELETE /me */
router.delete('/me', async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });

    // Collect all user chat media blob paths before deleting MongoDB sessions
    const sessions = await ChatSession.find({ userId: user._id })
      .select('guestId sessionImages sessionDocuments messages.attachments')
      .lean();
    const allowedOwners = new Set([`user_${String(user._id)}`]);
    const blobPaths = [];
    for (const s of sessions) {
      if (s?.guestId) allowedOwners.add(String(s.guestId));
      for (const img of s.sessionImages || []) {
        if (img?.storagePath) blobPaths.push(img.storagePath);
      }
      for (const doc of s.sessionDocuments || []) {
        if (doc?.storagePath) blobPaths.push(doc.storagePath);
      }
      for (const m of s.messages || []) {
        for (const att of m?.attachments || []) {
          if (att?.storagePath || att?.url) blobPaths.push(att.storagePath || att.url);
        }
      }
    }

    await Promise.all([
      ChatSession.deleteMany({ userId: user._id }),
      Notification.deleteMany({ userId: user._id }),
      Reminder.deleteMany({ userId: user._id }),
      PersonalTask.deleteMany({ user: user._id }),
      blobPaths.length > 0
        ? deleteBlobsByPaths(blobPaths, { allowedOwners: [...allowedOwners] }).catch((blobErr) => {
            console.warn('[user.delete] Azure blob cleanup warning:', blobErr?.message || blobErr);
          })
        : Promise.resolve(),
    ]);
    await User.findByIdAndDelete(user._id);
    void sendAccountDeletedEmail(user.email, user.name).catch(() => {});
    res.json({ message: 'Account deleted successfully' });
  } catch (err) {
    console.error('[user.delete]', err);
    res.status(500).json({ error: 'Failed to delete account', message: 'Failed to delete account' });
  }
});

/* GET /ai-profile */
router.get('/ai-profile', async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('name email userProfile personalizations').lean();
    if (!user) return msg(res, 404, 'User not found');
    const p = user.userProfile || {};
    res.json({
      userId: String(user._id),
      fullName: user.name || '',
      email: user.email || '',
      roles: Array.isArray(p.roles) ? p.roles : [],
      customRole: p.customRole || '',
      interests: Array.isArray(p.interests) ? p.interests : [],
      customInterests: p.customInterests || '',
      primaryGoals: Array.isArray(p.primaryGoals) ? p.primaryGoals : [],
      aboutUser: p.aboutUser || '',
      onboardingCompleted: Boolean(p.onboardingCompleted || user.personalizations?.onboardingCompleted),
      onboardingSnoozed: Boolean(p.onboardingSnoozed || user.personalizations?.onboardingSnoozed),
      chatsSinceOnboardingSkip: Number(p.chatsSinceOnboardingSkip ?? user.personalizations?.chatsSinceOnboardingSkip ?? 0),
      profileUpdatedAt: p.profileUpdatedAt || null,
    });
  } catch (err) {
    console.error('[user.ai-profile.get]', err);
    msg(res, 500, 'Failed to load AI profile');
  }
});

/* PUT /ai-profile */
router.put('/ai-profile', async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return msg(res, 404, 'User not found');
    const b = req.body || {};

    const cleanArr = (arr) =>
      Array.isArray(arr)
        ? [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 20)
        : undefined;

    const current = user.userProfile?.toObject ? user.userProfile.toObject() : { ...(user.userProfile || {}) };
    const next = {
      ...current,
      ...(cleanArr(b.roles) !== undefined ? { roles: cleanArr(b.roles) } : {}),
      ...(typeof b.customRole === 'string' ? { customRole: b.customRole.trim().slice(0, 200) } : {}),
      ...(cleanArr(b.interests) !== undefined ? { interests: cleanArr(b.interests) } : {}),
      ...(typeof b.customInterests === 'string' ? { customInterests: b.customInterests.trim().slice(0, 200) } : {}),
      ...(cleanArr(b.primaryGoals) !== undefined ? { primaryGoals: cleanArr(b.primaryGoals) } : {}),
      ...(typeof b.aboutUser === 'string' ? { aboutUser: b.aboutUser.trim().slice(0, 1500) } : {}),
      ...(typeof b.onboardingCompleted === 'boolean' ? { onboardingCompleted: b.onboardingCompleted } : {}),
      ...(typeof b.onboardingSnoozed === 'boolean' ? { onboardingSnoozed: b.onboardingSnoozed } : {}),
      ...(typeof b.chatsSinceOnboardingSkip === 'number'
        ? { chatsSinceOnboardingSkip: Math.max(0, Math.floor(b.chatsSinceOnboardingSkip)) }
        : {}),
      profileUpdatedAt: new Date(),
    };

    user.userProfile = next;
    user.personalizations = {
      ...(user.personalizations || {}),
      onboardingCompleted: Boolean(next.onboardingCompleted),
      onboardingSnoozed: Boolean(next.onboardingSnoozed),
      chatsSinceOnboardingSkip: Number(next.chatsSinceOnboardingSkip || 0),
      onboardingProfile: {
        roles: next.roles || [],
        customRole: next.customRole || '',
        useCases: next.interests || [],
        customUseCase: next.customInterests || '',
        aboutMe: next.aboutUser || '',
      },
    };
    user.markModified('userProfile');
    user.markModified('personalizations');
    await user.save();

    res.json({ success: true, userProfile: user.userProfile, personalizations: user.personalizations });
  } catch (err) {
    console.error('[user.ai-profile.put]', err);
    msg(res, 500, 'Failed to save AI profile');
  }
});

const ALLOWED_PERSONALIZATION_KEYS = new Set([
  'theme',
  'language',
  'countryCode',
  'region',
  'voiceId',
  'voicePresetId',
  'voiceRate',
  'voicePitch',
  'autoSpeakReplies',
  'saveHistory',
  'memoryEnabled',
  'notifications',
  'fontSize',
  'compactMode',
  'onboardingCompleted',
  'onboardingSnoozed',
  'chatsSinceOnboardingSkip',
  'onboardingProfile',
  'cookieConsent',
  'personalization',
  'general',
  'account',
]);

/* PUT /personalizations  { personalizations } */
router.put('/personalizations', async (req, res) => {
  try {
    const incoming = req.body?.personalizations;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'personalizations object is required', message: 'personalizations object is required' });
    }
    const serializedLen = Buffer.byteLength(JSON.stringify(incoming), 'utf8');
    if (serializedLen > 32 * 1024) {
      return res.status(413).json({ error: 'Personalizations payload too large (max 32 KB)', message: 'Personalizations payload too large (max 32 KB)' });
    }
    const sanitized = {};
    for (const [k, v] of Object.entries(incoming)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (ALLOWED_PERSONALIZATION_KEYS.has(k)) {
        sanitized[k] = v;
      }
    }
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    user.personalizations = { ...(user.personalizations || {}), ...sanitized };
    user.markModified('personalizations');
    await user.save();
    res.json({ success: true, personalizations: user.personalizations });
  } catch (err) {
    console.error('[user.personalizations]', err);
    res.status(500).json({ error: 'Failed to sync settings', message: 'Failed to sync settings' });
  }
});

/* POST /personalizations/reset */
router.post('/personalizations/reset', async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { personalizations: {} });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

/* ========================= Saved Long-Term Memories ========================= */
const MAX_USER_MEMORIES = 50;
const MAX_MEMORY_CHARS = 300;

/* GET /memories */
router.get('/memories', async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('memories personalizations').lean();
    if (!user) return msg(res, 404, 'User not found');
    const memories = Array.isArray(user.memories) ? user.memories : [];
    res.json({
      memories,
      memoryEnabled: user.personalizations?.memoryEnabled !== false,
    });
  } catch (err) {
    console.error('[user.memories.get]', err);
    msg(res, 500, 'Failed to load saved memories');
  }
});

/* POST /memories  { content, category? } */
router.post('/memories', async (req, res) => {
  try {
    const raw = String(req.body?.content || '').replace(/\s+/g, ' ').trim();
    if (!raw) return msg(res, 400, 'Memory content is required');
    const content = raw.slice(0, MAX_MEMORY_CHARS);
    const category = String(req.body?.category || 'general').trim().slice(0, 40) || 'general';

    const user = await User.findById(req.user.id);
    if (!user) return msg(res, 404, 'User not found');

    const maxMemoriesForPlan = getPlanConfig(resolveEffectivePlanId(user)).limits.maxMemories || MAX_USER_MEMORIES;
    const current = Array.isArray(user.memories) ? user.memories : [];
    const norm = content.toLowerCase();
    const existing = current.find((m) => String(m?.content || '').trim().toLowerCase() === norm);
    const now = new Date();

    let savedMemory;
    if (existing) {
      existing.content = content;
      existing.category = category;
      existing.source = 'manual';
      existing.updatedAt = now;
      savedMemory = existing;
    } else {
      if (current.length >= maxMemoriesForPlan) {
        const limitMsg = `Your current plan supports up to ${maxMemoriesForPlan} saved memories. Upgrade to AISA™ Plus or Pro for more!`;
        return res.status(403).json({
          code: 'MEMORY_LIMIT_REACHED',
          error: limitMsg,
          message: limitMsg,
          msg: limitMsg,
        });
      }
      savedMemory = {
        id: `mem_${crypto.randomBytes(6).toString('hex')}`,
        content,
        category,
        source: 'manual',
        createdAt: now,
        updatedAt: now,
      };
      current.push(savedMemory);
    }

    user.memories = current;
    user.markModified('memories');
    await user.save();

    res.status(201).json({
      success: true,
      memory: savedMemory,
      memories: user.memories,
    });
  } catch (err) {
    console.error('[user.memories.post]', err);
    msg(res, 500, 'Failed to save memory');
  }
});

/* DELETE /memories/:memoryId */
router.delete('/memories/:memoryId', async (req, res) => {
  try {
    const memoryId = String(req.params.memoryId || '').trim();
    if (!memoryId) return msg(res, 400, 'memoryId is required');

    const user = await User.findById(req.user.id);
    if (!user) return msg(res, 404, 'User not found');

    const current = Array.isArray(user.memories) ? user.memories : [];
    user.memories = current.filter((m) => String(m?.id || '') !== memoryId);
    user.markModified('memories');
    await user.save();

    res.json({ success: true, memories: user.memories });
  } catch (err) {
    console.error('[user.memories.deleteOne]', err);
    msg(res, 500, 'Failed to delete memory');
  }
});

/* DELETE /memories */
router.delete('/memories', async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return msg(res, 404, 'User not found');

    user.memories = [];
    user.markModified('memories');
    await user.save();

    res.json({ success: true, memories: [] });
  } catch (err) {
    console.error('[user.memories.deleteAll]', err);
    msg(res, 500, 'Failed to clear memories');
  }
});

/* DELETE /notifications */
router.delete('/notifications', async (req, res) => {
  try {
    await Notification.deleteMany({ userId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

/* POST /push-token  { token } */
router.post('/push-token', async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token || token.length > 256 || /\s/.test(token)) {
      return res.status(400).json({ error: 'Valid push token is required', message: 'Valid push token is required' });
    }
    const user = await User.findById(req.user.id).select('expoPushTokens');
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    const nextTokens = [...new Set([...(user.expoPushTokens || []).filter((t) => t !== token), token])].slice(-10);
    user.expoPushTokens = nextTokens;
    await user.save();
    res.json({ success: true });
  } catch (err) {
    console.error('[user.push-token.post]', err);
    res.status(500).json({ error: 'Failed to save push token', message: 'Failed to save push token' });
  }
});

/* DELETE /push-token  { token } */
router.delete('/push-token', async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (token) await User.findByIdAndUpdate(req.user.id, { $pull: { expoPushTokens: token } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

export default router;

