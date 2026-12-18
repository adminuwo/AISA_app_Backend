import GuestUsage from '../models/GuestUsage.js';
import User from '../models/User.js';
import { GUEST_LIMITS, getPlanConfig, normalizePlanId } from '../config/plans.js';

const burstBuckets = new Map();

/** Returns current date key in IST (Asia/Kolkata, UTC+5:30) as YYYY-MM-DD. */
export function getIstDayKey(date = new Date()) {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).toISOString().slice(0, 10);
}

/** Returns current month key in IST as YYYY-MM. */
export function getIstMonthKey(date = new Date()) {
  return getIstDayKey(date).slice(0, 7);
}

/** Extracts normalized client IP using Express's trusted proxy resolution (prevents X-Forwarded-For spoofing). */
export function getClientIp(req) {
  const raw = String(req.ip || req.socket?.remoteAddress || 'anon').trim();
  return raw.replace(/^::ffff:/, '').trim() || 'anon';
}

export function getGuestKeys(req) {
  const fpRaw = String(req.headers['x-device-fingerprint'] || '').trim();
  const ip = getClientIp(req);
  const dayKey = getIstDayKey();
  return {
    fpKey: fpRaw ? `fp_${fpRaw}` : `fp_${ip}`,
    ipDayKey: `ip_${ip}_${dayKey}`,
    ip,
  };
}

/**
 * Resolves the user's currently active plan, automatically honoring subscription expiry.
 */
export function resolveEffectivePlanId(user) {
  if (!user) return 'free';
  const rawPlan = normalizePlanId(user.plan);
  if (rawPlan === 'free') return 'free';

  const expiresAt = user.subscription?.expiresAt ? new Date(user.subscription.expiresAt) : null;
  if (expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() <= Date.now()) {
    // Non-blocking background downgrade so DB reflects expired status
    const uid = user.id || user._id;
    if (uid) {
      void User.updateOne(
        { _id: uid },
        { $set: { plan: 'free', 'subscription.status': 'expired' } }
      ).catch(() => {});
    }
    return 'free';
  }
  return rawPlan;
}

/**
 * Computes current-cycle usage counts cleanly (auto-zeroing expired daily/monthly buckets).
 */
export function getEffectiveUsage(user) {
  const planId = resolveEffectivePlanId(user);
  const plan = getPlanConfig(planId);
  const today = getIstDayKey();
  const month = getIstMonthKey();
  const u = user?.usage || {};

  const dailyChatCount = u.dailyResetKey === today ? Math.max(0, Number(u.dailyChatCount) || 0) : 0;
  const monthlyUploadCount =
    u.monthlyResetKey === month ? Math.max(0, Number(u.monthlyUploadCount) || 0) : 0;
  const monthlyVoiceSecondsUsed =
    u.monthlyResetKey === month ? Math.max(0, Number(u.monthlyVoiceSecondsUsed) || 0) : 0;
  const bonusVoiceSeconds = Math.max(0, Number(u.bonusVoiceSeconds) || 0);

  const totalVoiceBudgetSeconds = plan.limits.monthlyVoiceSeconds + bonusVoiceSeconds;
  const voiceSecondsRemaining = Math.max(0, totalVoiceBudgetSeconds - monthlyVoiceSecondsUsed);

  const subscriptionStatus =
    planId === 'free'
      ? user?.subscription?.status === 'expired'
        ? 'expired'
        : 'free'
      : 'active';
  const billingCycle = user?.subscription?.billingCycle || 'none';
  const expiresAt = user?.subscription?.expiresAt || null;

  return {
    planId,
    planName: plan.name,
    plan,
    subscriptionStatus,
    billingCycle,
    expiresAt,
    today,
    month,
    dailyChatCount,
    dailyChatLimit: plan.limits.dailyChats,
    dailyChatsRemaining: Math.max(0, plan.limits.dailyChats - dailyChatCount),
    monthlyUploadCount,
    monthlyUploadLimit: plan.limits.monthlyUploads,
    monthlyUploadsRemaining: Math.max(0, plan.limits.monthlyUploads - monthlyUploadCount),
    monthlyVoiceSecondsUsed,
    monthlyVoiceLimitSeconds: plan.limits.monthlyVoiceSeconds,
    monthlyVoiceSecondsLimit: plan.limits.monthlyVoiceSeconds,
    bonusVoiceSeconds,
    voiceSecondsRemaining,
    voiceMinutesUsed: Math.round((monthlyVoiceSecondsUsed / 60) * 10) / 10,
    voiceMinutesLimit: Math.round((totalVoiceBudgetSeconds / 60) * 10) / 10,
    voiceMinutesRemaining: Math.round((voiceSecondsRemaining / 60) * 10) / 10,
    maxMemories: plan.limits.maxMemories,
    pastChatsEnabled: plan.limits.pastChatsEnabled,
    allowedVoiceIds: plan.limits.allowedVoiceIds,
    subscription: {
      plan: planId,
      billingCycle,
      status: subscriptionStatus,
      startedAt: user?.subscription?.startedAt || null,
      expiresAt,
    },
  };
}

/** Sliding-window burst guard (anti-bot & anti-bruteforce protection). */
export function checkBurstLimit(key, maxRequests, windowMs = 60_000) {
  const now = Date.now();
  const cutoff = now - Math.max(1000, Number(windowMs) || 60_000);
  const arr = (burstBuckets.get(key) || []).filter((ts) => ts > cutoff);
  if (arr.length >= maxRequests) {
    burstBuckets.set(key, arr);
    return false;
  }
  arr.push(now);
  burstBuckets.set(key, arr);
  if (burstBuckets.size > 5000) {
    const firstKey = burstBuckets.keys().next().value;
    if (firstKey) burstBuckets.delete(firstKey);
  }
  return true;
}

/**
 * Checks chat & file upload quotas for both guests (dual fingerprint + IP) and authenticated users.
 */
export async function checkChatAndMediaQuota(req, { imageCount = 0, docCount = 0 } = {}) {
  const fileCount = Math.max(0, imageCount) + Math.max(0, docCount);

  if (!req.user) {
    if (fileCount > 0) {
      return {
        ok: false,
        status: 403,
        code: 'GUEST_MEDIA_NOT_ALLOWED',
        message: 'Please log in or create an account to upload images or documents.',
      };
    }
    const { fpKey, ipDayKey, ip } = getGuestKeys(req);
    if (!checkBurstLimit(`guest:${ip}`, 10)) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many messages in a short time. Please wait a moment and try again.',
      };
    }
    const [fpDoc, ipDoc] = await Promise.all([
      GuestUsage.findOne({ fingerprint: fpKey }).lean(),
      GuestUsage.findOne({ fingerprint: ipDayKey }).lean(),
    ]);
    if (
      (fpDoc?.chatCount || 0) >= GUEST_LIMITS.chatsPerFingerprint ||
      (ipDoc?.chatCount || 0) >= GUEST_LIMITS.chatsPerIpPerDay
    ) {
      return {
        ok: false,
        status: 403,
        code: 'GUEST_CHAT_LIMIT_REACHED',
        message: 'You have used your free guest chats. Please sign in to get 10 free chats every day!',
      };
    }
    return { ok: true, planId: 'free', fileCount: 0 };
  }

  const eff = getEffectiveUsage(req.user);
  if (!checkBurstLimit(`user:${req.user.id}`, eff.plan.limits.burstPerMinute)) {
    return {
      ok: false,
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'You are sending messages too quickly. Please pause a few seconds and try again.',
    };
  }

  if (imageCount > eff.plan.limits.maxFilesPerMessage || docCount > eff.plan.limits.maxFilesPerMessage || fileCount > eff.plan.limits.maxFilesPerMessage) {
    return {
      ok: false,
      status: 400,
      code: 'TOO_MANY_FILES_PER_MESSAGE',
      message: `You can attach up to ${eff.plan.limits.maxFilesPerMessage} files per message.`,
    };
  }

  if (eff.dailyChatCount >= eff.dailyChatLimit) {
    return {
      ok: false,
      status: 403,
      code: eff.planId === 'free' ? 'FREE_CHAT_LIMIT_REACHED' : 'DAILY_FUP_LIMIT_REACHED',
      message:
        eff.planId === 'free'
          ? 'You have used your 10 free chats for today. Upgrade to AISA™ Plus (₹99/mo) for Unlimited chats or come back tomorrow!'
          : 'You have reached today’s fair-use chat limit. Your daily limit resets automatically at midnight IST.',
    };
  }

  if (fileCount > 0 && eff.monthlyUploadCount + fileCount > eff.monthlyUploadLimit) {
    return {
      ok: false,
      status: 403,
      code: eff.planId === 'free' ? 'FREE_MEDIA_LIMIT_REACHED' : 'MONTHLY_UPLOAD_LIMIT_REACHED',
      message:
        eff.planId === 'free'
          ? 'You have used your 2 free monthly uploads. Upgrade to AISA™ Plus (₹99/mo) for 20 uploads/month!'
          : `You have reached your ${eff.monthlyUploadLimit} monthly file uploads limit. Upgrade your plan for more uploads.`,
    };
  }

  return { ok: true, planId: eff.planId, eff, fileCount };
}

/**
 * Checks unified monthly Voice Pool (Live Voice + Speaker TTS + Mic STT).
 */
export async function checkVoiceQuota(req, { estimatedSeconds = 10, voiceId = '', isPreview = false } = {}) {
  if (isPreview) {
    const ip = getClientIp(req);
    const actor = req.user?.id ? `user:${req.user.id}` : `ip:${ip}`;
    // Allow auditioning all 10 voices smoothly while preventing infinite free Azure TTS abuse
    if (
      !checkBurstLimit(`tts_preview_min:${actor}`, 12, 60_000) ||
      !checkBurstLimit(`tts_preview_hr:${actor}`, 25, 60 * 60_000)
    ) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many voice preview requests. Please wait before previewing more voices.',
      };
    }
    return { ok: true, planId: req.user ? resolveEffectivePlanId(req.user) : 'free', isPreview: true };
  }

  if (!req.user) {
    const { ip } = getGuestKeys(req);
    if (!checkBurstLimit(`guest_voice:${ip}`, 8)) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many voice requests. Please sign in to continue.',
      };
    }
    return { ok: true, planId: 'free', voiceId: 'ananya' };
  }

  const eff = getEffectiveUsage(req.user);
  if (!checkBurstLimit(`user_voice:${req.user.id}`, eff.plan.limits.burstPerMinute)) {
    return {
      ok: false,
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many voice requests in a minute. Please wait a moment.',
    };
  }

  if (eff.voiceSecondsRemaining <= 0 || (estimatedSeconds > 30 && estimatedSeconds > eff.voiceSecondsRemaining + 20)) {
    return {
      ok: false,
      status: 403,
      code: 'VOICE_QUOTA_EXCEEDED',
      message:
        eff.planId === 'free'
          ? 'You have used your 2 free voice minutes for this month. Upgrade to AISA™ Plus (₹99/mo) for 15 mins + all 10 voices!'
          : 'You have used your monthly voice minutes. Add a ₹49 Voice Top-Up (+30 mins) or upgrade to AISA™ Pro (90 mins/mo)!',
    };
  }

  // Enforce plan voice selection (Free uses default 'ananya'; Plus/Pro get all 10)
  const reqVoice = String(voiceId || '').trim().toLowerCase();
  const effectiveVoiceId =
    reqVoice && eff.allowedVoiceIds.includes(reqVoice)
      ? reqVoice
      : eff.allowedVoiceIds[0];

  return {
    ok: true,
    planId: eff.planId,
    eff,
    effectiveVoiceId,
    estimatedSeconds,
  };
}

/**
 * Atomically records chat + upload usage, resetting expired daily/monthly buckets.
 */
export async function recordChatAndMediaUsage(req, { fileCount = 0 } = {}) {
  const safeFiles = Math.max(0, Number(fileCount) || 0);
  if (!req.user) {
    const { fpKey, ipDayKey } = getGuestKeys(req);
    await Promise.all([
      GuestUsage.updateOne({ fingerprint: fpKey }, { $inc: { chatCount: 1 } }, { upsert: true }),
      GuestUsage.updateOne({ fingerprint: ipDayKey }, { $inc: { chatCount: 1 } }, { upsert: true }),
    ]);
    return;
  }

  const today = getIstDayKey();
  const month = getIstMonthKey();

  // Single atomic MongoDB pipeline update (race-free under concurrent requests & multi-replica scaling)
  await User.updateOne(
    { _id: req.user.id },
    [
      {
        $set: {
          'usage.dailyChatCount': {
            $add: [
              {
                $cond: [
                  { $eq: ['$usage.dailyResetKey', today] },
                  { $ifNull: ['$usage.dailyChatCount', 0] },
                  0,
                ],
              },
              1,
            ],
          },
          'usage.dailyResetKey': today,
          'usage.monthlyUploadCount': {
            $add: [
              {
                $cond: [
                  { $eq: ['$usage.monthlyResetKey', month] },
                  { $ifNull: ['$usage.monthlyUploadCount', 0] },
                  0,
                ],
              },
              safeFiles,
            ],
          },
          'usage.monthlyVoiceSecondsUsed': {
            $cond: [
              { $eq: ['$usage.monthlyResetKey', month] },
              { $ifNull: ['$usage.monthlyVoiceSecondsUsed', 0] },
              0,
            ],
          },
          'usage.monthlyResetKey': month,
          'usage.chatCount': { $add: [{ $ifNull: ['$usage.chatCount', 0] }, 1] },
          'usage.mediaUploadCount': { $add: [{ $ifNull: ['$usage.mediaUploadCount', 0] }, safeFiles] },
        },
      },
    ],
    { updatePipeline: true }
  );
}

/**
 * Atomically deducts spoken/transcribed voice seconds from monthly Voice Pool (and bonusVoiceSeconds overflow).
 */
export async function recordVoiceUsage(req, { secondsUsed = 0, countAsChat = false } = {}) {
  const sec = Math.max(1, Math.round(Number(secondsUsed) || 0));
  if (!req.user) {
    if (countAsChat) await recordChatAndMediaUsage(req, { fileCount: 0 });
    return;
  }

  const user = await User.findById(req.user.id).select('plan subscription usage');
  if (!user) return;
  const eff = getEffectiveUsage(user);
  const today = eff.today;
  const month = eff.month;

  const prevVoiceUsed = eff.monthlyVoiceSecondsUsed;
  const monthlyIncludedLimit = eff.monthlyVoiceLimitSeconds;
  const newMonthlyVoiceUsed = prevVoiceUsed + sec;

  // Deduct overflow beyond included monthly quota from bonusVoiceSeconds
  let nextBonus = eff.bonusVoiceSeconds;
  if (newMonthlyVoiceUsed > monthlyIncludedLimit && nextBonus > 0) {
    const prevOverflow = Math.max(0, prevVoiceUsed - monthlyIncludedLimit);
    const newOverflow = Math.max(0, newMonthlyVoiceUsed - monthlyIncludedLimit);
    const deltaOverflow = Math.max(0, newOverflow - prevOverflow);
    nextBonus = Math.max(0, nextBonus - deltaOverflow);
  }

  const $set = {
    'usage.monthlyVoiceSecondsUsed': Math.min(
      newMonthlyVoiceUsed,
      monthlyIncludedLimit + eff.bonusVoiceSeconds
    ),
    'usage.monthlyResetKey': month,
    'usage.monthlyUploadCount': eff.monthlyUploadCount,
    'usage.bonusVoiceSeconds': nextBonus,
  };

  if (countAsChat) {
    $set['usage.dailyChatCount'] = eff.dailyChatCount + 1;
    $set['usage.dailyResetKey'] = today;
  }

  await User.updateOne(
    { _id: user._id },
    {
      $set,
      ...(countAsChat ? { $inc: { 'usage.chatCount': 1 } } : {}),
    }
  );
}

/** Helper to estimate spoken TTS seconds from character length (~14 chars/sec = ~840 chars/min). */
export function estimateTtsSeconds(text) {
  const len = String(text || '').trim().length;
  return Math.max(2, Math.ceil(len / 14));
}
