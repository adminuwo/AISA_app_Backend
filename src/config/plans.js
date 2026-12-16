import { AISA_VOICE_CATALOG, DEFAULT_VOICE_ID } from '../services/tts.service.js';

const ALL_VOICE_IDS = AISA_VOICE_CATALOG.map((v) => v.id);

export const PLANS = {
  free: {
    id: 'free',
    name: 'AISA™ Free',
    badge: '',
    tagline: 'Daily discovery & habit building',
    monthlyPriceInr: 0,
    yearlyPriceInr: 0,
    originalMonthlyPriceInr: 0,
    limits: {
      dailyChats: 10,
      monthlyUploads: 2,
      maxFilesPerMessage: 2,
      monthlyVoiceSeconds: 120, // 2 mins/mo
      maxMemories: 5,
      pastChatsEnabled: false,
      allowedVoiceIds: [DEFAULT_VOICE_ID],
      premiumAgents: false,
      burstPerMinute: 10,
      dailyWebSearches: 5,
    },
    features: [
      '10 AI chats every day (resets daily)',
      '2 PDF / document / image uploads per month',
      '2 mins Live Voice & neural audio per month (Ananya voice)',
      '5 cross-chat Saved Memories',
      'Access to free AI-MALL Marketplace agents',
    ],
  },
  plus: {
    id: 'plus',
    name: 'AISA™ Plus',
    badge: 'Most Popular',
    tagline: 'Students, creators & everyday users',
    monthlyPriceInr: 99,
    yearlyPriceInr: 999,
    originalMonthlyPriceInr: 199,
    limits: {
      dailyChats: 100, // Unlimited* (FUP: 100/day)
      monthlyUploads: 20,
      maxFilesPerMessage: 2,
      monthlyVoiceSeconds: 900, // 15 mins/mo
      maxMemories: 25,
      pastChatsEnabled: true,
      allowedVoiceIds: ALL_VOICE_IDS,
      premiumAgents: false,
      burstPerMinute: 15,
      dailyWebSearches: 25,
    },
    features: [
      'Unlimited* AI text chats in 19+ languages',
      '20 PDF / document / image uploads per month',
      '15 mins Voice Pool / month (Live Voice + Speaker + Mic)',
      'All 10 Hindi, Hinglish & Indian/Global neural voices',
      '25 Saved Memories + 50-Chat Past History recall',
    ],
  },
  pro: {
    id: 'pro',
    name: 'AISA™ Pro',
    badge: 'Best Value',
    tagline: 'Power users, developers & founders',
    monthlyPriceInr: 299,
    yearlyPriceInr: 2999,
    originalMonthlyPriceInr: 499,
    limits: {
      dailyChats: 300, // Unlimited* Priority (FUP: 300/day)
      monthlyUploads: 100,
      maxFilesPerMessage: 2,
      monthlyVoiceSeconds: 5400, // 90 mins/mo
      maxMemories: 50,
      pastChatsEnabled: true,
      allowedVoiceIds: ALL_VOICE_IDS,
      premiumAgents: true,
      burstPerMinute: 25,
      dailyWebSearches: 80,
    },
    features: [
      'Unlimited* Priority AI chats in 19+ languages',
      '100 PDF / document / image uploads per month (5× Plus)',
      '90 mins Voice Pool / month (6× Plus)',
      'All 10 Hindi, Hinglish & Indian/Global neural voices',
      '50 Saved Memories + full access to all 145 AI-MALL agents',
    ],
  },
};

export const GST_PERCENT = 18;
export const GST_RATE = GST_PERCENT / 100;

export function computeGstPricing(baseInr) {
  const safeBase = Math.max(0, Number(baseInr) || 0);
  const basePaise = Math.round(safeBase * 100);
  const gstPaise = Math.round(basePaise * GST_RATE);
  const totalPaise = basePaise + gstPaise;
  return {
    baseInr: Number((basePaise / 100).toFixed(2)),
    basePaise,
    gstPercent: GST_PERCENT,
    gstPaise,
    gstInr: Number((gstPaise / 100).toFixed(2)),
    totalPaise,
    totalInr: Number((totalPaise / 100).toFixed(2)),
  };
}

export const VOICE_TOPUP_ADDON = {
  id: 'voice_topup_30',
  name: 'Voice Top-Up (+30 Mins)',
  priceInr: 49,
  ...computeGstPricing(49),
  bonusSeconds: 1800, // 30 mins
  appleProductId: 'aisa_voice_topup',
  description: 'Add 30 extra minutes of Live Voice, Speaker TTS & Mic transcription (never expires).',
};

export const APPLE_IAP_PRODUCTS = {
  // Reused Approved App Store Connect subscription SKUs (exact case-sensitive IDs)
  aisa_creator: {
    productId: 'aisa_creator',
    planId: 'plus',
    itemType: 'plan',
    billingCycle: 'monthly',
    durationDays: 30,
    baseInr: 99,
    name: 'AISA™ Plus (Monthly)',
  },
  aisa_creator_yearly: {
    productId: 'aisa_creator_yearly',
    planId: 'plus',
    itemType: 'plan',
    billingCycle: 'yearly',
    durationDays: 365,
    baseInr: 999,
    name: 'AISA™ Plus (Yearly)',
  },
  Aisa_Startup: {
    productId: 'Aisa_Startup',
    planId: 'pro',
    itemType: 'plan',
    billingCycle: 'monthly',
    durationDays: 30,
    baseInr: 299,
    name: 'AISA™ Pro (Monthly)',
  },
  aisa_startup_yearly: {
    productId: 'aisa_startup_yearly',
    planId: 'pro',
    itemType: 'plan',
    billingCycle: 'yearly',
    durationDays: 365,
    baseInr: 2999,
    name: 'AISA™ Pro (Yearly)',
  },
  // Aliases kept for backward compatibility
  aisa_plus_monthly: {
    productId: 'aisa_plus_monthly',
    planId: 'plus',
    itemType: 'plan',
    billingCycle: 'monthly',
    durationDays: 30,
    baseInr: 99,
    name: 'AISA™ Plus (Monthly)',
  },
  aisa_plus_yearly: {
    productId: 'aisa_plus_yearly',
    planId: 'plus',
    itemType: 'plan',
    billingCycle: 'yearly',
    durationDays: 365,
    baseInr: 999,
    name: 'AISA™ Plus (Yearly)',
  },
  aisa_pro_monthly: {
    productId: 'aisa_pro_monthly',
    planId: 'pro',
    itemType: 'plan',
    billingCycle: 'monthly',
    durationDays: 30,
    baseInr: 299,
    name: 'AISA™ Pro (Monthly)',
  },
  aisa_pro_yearly: {
    productId: 'aisa_pro_yearly',
    planId: 'pro',
    itemType: 'plan',
    billingCycle: 'yearly',
    durationDays: 365,
    baseInr: 2999,
    name: 'AISA™ Pro (Yearly)',
  },
  aisa_voice_topup: {
    productId: 'aisa_voice_topup',
    planId: 'voice_topup_30',
    itemType: 'voice_topup',
    billingCycle: 'one_time',
    durationDays: 0,
    baseInr: 49,
    name: 'Voice Top-Up (+30 Mins)',
  },
  aisa_voice_topup_30: {
    productId: 'aisa_voice_topup_30',
    planId: 'voice_topup_30',
    itemType: 'voice_topup',
    billingCycle: 'one_time',
    durationDays: 0,
    baseInr: 49,
    name: 'Voice Top-Up (+30 Mins)',
  },
};

export const GUEST_LIMITS = {
  chatsPerFingerprint: 4,
  chatsPerIpPerDay: 8,
};

export function normalizePlanId(raw) {
  const key = String(raw || 'free').trim().toLowerCase();
  if (key === 'plus' || key === 'starter') return 'plus';
  if (key === 'pro' || key === 'quantum' || key === 'team' || key === 'enterprise') return 'pro';
  return 'free';
}

export function getPlanConfig(planId) {
  return PLANS[normalizePlanId(planId)] || PLANS.free;
}

export function getPublicPlanCatalog() {
  return [PLANS.free, PLANS.plus, PLANS.pro].map((p) => {
    const monthlyGst = computeGstPricing(p.monthlyPriceInr);
    const yearlyGst = computeGstPricing(p.yearlyPriceInr);
    return {
      id: p.id,
      name: p.name,
      badge: p.badge,
      tagline: p.tagline,
      monthlyPriceInr: p.monthlyPriceInr,
      yearlyPriceInr: p.yearlyPriceInr,
      originalMonthlyPriceInr: p.originalMonthlyPriceInr,
      gstPercent: GST_PERCENT,
      monthlyGstInr: monthlyGst.gstInr,
      monthlyTotalInr: monthlyGst.totalInr,
      yearlyGstInr: yearlyGst.gstInr,
      yearlyTotalInr: yearlyGst.totalInr,
      appleProductIds:
        p.id === 'plus'
          ? { monthly: 'aisa_creator', yearly: 'aisa_creator_yearly' }
          : p.id === 'pro'
            ? { monthly: 'Aisa_Startup', yearly: 'aisa_startup_yearly' }
            : null,
      limits: {
        dailyChats: p.limits.dailyChats,
        unlimitedLabel: p.id !== 'free',
        monthlyUploads: p.limits.monthlyUploads,
        monthlyVoiceMinutes: Math.round(p.limits.monthlyVoiceSeconds / 60),
        maxMemories: p.limits.maxMemories,
        pastChatsEnabled: p.limits.pastChatsEnabled,
        voiceCount: p.limits.allowedVoiceIds.length,
        premiumAgents: p.limits.premiumAgents,
        dailyWebSearches: p.limits.dailyWebSearches,
      },
      features: p.features,
    };
  });
}
