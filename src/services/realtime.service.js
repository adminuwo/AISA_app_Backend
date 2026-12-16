import { env } from '../config/env.js';
import { getPlanConfig } from '../config/plans.js';
import { getIstDayKey } from './usage.service.js';

const CACHE_MAX_ENTRIES = 500;
const TAVILY_TRACK_MAX_ENTRIES = 5000;
const MAX_CONTEXT_CHARS = 3500;

const CACHE_TTL_MS = {
  weather: 10 * 60_000,
  currency: 15 * 60_000,
  crypto: 3 * 60_000,
  metals: 10 * 60_000,
  news_and_web: 10 * 60_000,
};

const realtimeCache = new Map();
const tavilyDailyUsage = new Map();

const COMMON_HEADERS = {
  'User-Agent': 'AISA-Assistant/1.0 (+https://aisa24.com)',
  Accept: 'application/json, application/xml, text/xml, */*',
};

/* ---------------- Dictionaries & Patterns ---------------- */

const CITY_ALIASES = {
  bangluru: 'Bengaluru',
  banglore: 'Bengaluru',
  bengluru: 'Bengaluru',
  bengaluru: 'Bengaluru',
  bangaluru: 'Bengaluru',
  bangalore: 'Bengaluru',
  blr: 'Bengaluru',
  dilli: 'New Delhi',
  delhi: 'New Delhi',
  'new delhi': 'New Delhi',
  bombay: 'Mumbai',
  mumbai: 'Mumbai',
  hydrabad: 'Hyderabad',
  hyderabad: 'Hyderabad',
  hyd: 'Hyderabad',
  calcutta: 'Kolkata',
  kolkatta: 'Kolkata',
  kolkata: 'Kolkata',
  madras: 'Chennai',
  chenai: 'Chennai',
  chennai: 'Chennai',
  ahmadabad: 'Ahmedabad',
  ahemdabad: 'Ahmedabad',
  ahmedabad: 'Ahmedabad',
  gurgaon: 'Gurugram',
  gurugram: 'Gurugram',
  puna: 'Pune',
  poona: 'Pune',
  pune: 'Pune',
  vizag: 'Visakhapatnam',
  visakhapatnam: 'Visakhapatnam',
  cochin: 'Kochi',
  kochi: 'Kochi',
  trivandrum: 'Thiruvananthapuram',
  thiruvananthapuram: 'Thiruvananthapuram',
  mysore: 'Mysuru',
  mysuru: 'Mysuru',
  baroda: 'Vadodara',
  vadodara: 'Vadodara',
  banaras: 'Varanasi',
  benaras: 'Varanasi',
  varanasi: 'Varanasi',
  jabalpoor: 'Jabalpur',
  jabalpur: 'Jabalpur',
  jaipoor: 'Jaipur',
  jaipur: 'Jaipur',
  lakhnow: 'Lucknow',
  lukhnow: 'Lucknow',
  lucknow: 'Lucknow',
  chd: 'Chandigarh',
  chandigarh: 'Chandigarh',
  noida: 'Noida',
  indore: 'Indore',
  bhopal: 'Bhopal',
  surat: 'Surat',
  nagpur: 'Nagpur',
  patna: 'Patna',
  guwahati: 'Guwahati',
  nyc: 'New York',
  'new york': 'New York',
  sf: 'San Francisco',
  'san francisco': 'San Francisco',
  la: 'Los Angeles',
  'los angeles': 'Los Angeles',
  uk: 'London',
  london: 'London',
};

const INDIA_CITIES_FOR_METALS = [
  'bengaluru',
  'bangalore',
  'bangluru',
  'delhi',
  'new delhi',
  'mumbai',
  'chennai',
  'kolkata',
  'hyderabad',
  'pune',
  'jaipur',
  'ahmedabad',
  'jabalpur',
  'lucknow',
  'indore',
  'bhopal',
  'surat',
  'nagpur',
  'patna',
  'chandigarh',
  'kochi',
  'guwahati',
];

const CURRENCY_PATTERNS = [
  { code: 'USD', re: /\b(?:usd|us\s*doll[ae]rs?|doll[ae]rs?)\b/i },
  { code: 'INR', re: /\b(?:inr|indian\s*rup(?:ee|ie|ay|iy)[ae]?s?|rup(?:ee|ie|ay|iy)[ae]?s?|rs\.?)\b/i },
  { code: 'EUR', re: /\b(?:eur|euros?|yuro)\b/i },
  { code: 'GBP', re: /\b(?:gbp|pounds?|paund|sterling)\b/i },
  { code: 'AED', re: /\b(?:aed|dirhams?|dhirham)\b/i },
  { code: 'JPY', re: /\b(?:jpy|yen)\b/i },
  { code: 'CAD', re: /\b(?:cad|canadian\s*doll[ae]rs?)\b/i },
  { code: 'AUD', re: /\b(?:aud|australian\s*doll[ae]rs?)\b/i },
  { code: 'SGD', re: /\b(?:sgd|singapore\s*doll[ae]rs?)\b/i },
  { code: 'CHF', re: /\b(?:chf|swiss\s*francs?)\b/i },
  { code: 'CNY', re: /\b(?:cny|yuan|rmb)\b/i },
  { code: 'SAR', re: /\b(?:sar|riyals?|rials?)\b/i },
  { code: 'THB', re: /\b(?:thb|baht)\b/i },
  { code: 'MYR', re: /\b(?:myr|ringgit)\b/i },
  { code: 'PKR', re: /\b(?:pkr)\b/i },
  { code: 'BDT', re: /\b(?:bdt|taka)\b/i },
  { code: 'NPR', re: /\b(?:npr)\b/i },
];

const CRYPTO_PATTERNS = [
  { id: 'bitcoin', label: 'Bitcoin (BTC)', re: /\b(?:bitcoin|btc)\b/i },
  { id: 'ethereum', label: 'Ethereum (ETH)', re: /\b(?:ethereum|eth)\b/i },
  { id: 'solana', label: 'Solana (SOL)', re: /\bsolana\b/i, shortRe: /\bsol\b/i },
  { id: 'dogecoin', label: 'Dogecoin (DOGE)', re: /\b(?:dogecoin|doge)\b/i },
  { id: 'ripple', label: 'XRP (Ripple)', re: /\b(?:ripple|xrp)\b/i },
  { id: 'cardano', label: 'Cardano (ADA)', re: /\bcardano\b/i, shortRe: /\bada\b/i },
  { id: 'binancecoin', label: 'BNB', re: /\b(?:bnb|binance\s*coin)\b/i },
  { id: 'tether', label: 'Tether (USDT)', re: /\b(?:tether|usdt)\b/i },
  { id: 'litecoin', label: 'Litecoin (LTC)', re: /\b(?:litecoin|ltc)\b/i },
  { id: 'matic-network', label: 'Polygon (POL/MATIC)', re: /\b(?:polygon|matic)\b/i, shortRe: /\bpol\b/i },
  { id: 'shiba-inu', label: 'Shiba Inu (SHIB)', re: /\b(?:shiba\s*inu|shib)\b/i },
  { id: 'the-open-network', label: 'Toncoin (TON)', re: /\btoncoin\b/i, shortRe: /\bton\b/i },
];

const CRYPTO_CONTEXT_RE = /\b(price|rate|crypto|cryptocurrency|coin|usd|inr|today|value|market|cost|kitna|kya)\b/i;

const WEATHER_TRIGGER_RE =
  /(?:weather|temperature|\btemp\b|forecast|humidity|\baqi\b|air quality|raining|\brain\b|mausam|tapman|barish|baarish|garmi|sardi|thandi|मौसम|तापमान|बारिश)/i;

const METALS_ITEM_RE = /(?:gold|silver|sona|sone|chandi|सोना|चांदी|bullion|ibja)/i;
const METALS_PRICE_RE =
  /(?:price|rate|rates|cost|today|bhav|daam|kya|kitna|gram|10g|tola|24k|22k|18k|भाव|दाम|कीमत)/i;
const METALS_KARAT_RE = /\b(?:24k|22k|18k)\s+gold\b/i;

const CURRENCY_CONTEXT_RE =
  /(?:\bto\b|\bin\b|\binto\b|\bvs\b|rate|exchange|value|price|convert|kitna|kitne|=|\d)/i;

const DATETIME_RE =
  /(?:today'?s?\s+date|what(?:'s|\s+is)\s+(?:the\s+)?(?:today'?s?\s+)?(?:current\s+)?(?:date|time|day|year)|what\s+is\s+today\s+date|what\s+day\s+is\s+(?:it|today)|current\s+(?:date|time)|aaj\s+(?:ki\s+)?(?:date|tareekh|tarikh|din|vaar)|abhi\s+(?:kya\s+)?(?:time|samay))/i;

const NON_CLOCK_DOMAIN_RE =
  /\b(price|rate|rates|cost|value|worth|exchange|weather|temp|temperature|gold|silver|dollar|doller|rupee|bitcoin|crypto|news|update|updates|score|stock|nifty|sensex|exact|exactly)\b/i;

const FOLLOW_UP_CUE_RE =
  /\b(exact|exactly|today|today'?s|now|right now|latest|current|price|rate|cost|value|what about|how about|and in|and for|for \d+|tomorrow|more details|tell me more|same|that|it|22k|24k|18k|silver)\b/i;

const GENERIC_FOLLOWUP_WORDS = new Set([
  'the', 'of', 'a', 'an', 'in', 'for', 'as', 'to', 'today', 'todays', 'date',
  'exact', 'exactly', 'price', 'rate', 'rates', 'cost', 'value', 'current',
  'latest', 'right', 'now', 'tell', 'me', 'what', 'about', 'and', 'how', 'is',
  'are', 'details', 'more', 'please', 'same', 'that', 'it',
]);

const RECENCY_RE =
  /\b(latest|recent|recently|newest|breaking|trending|live|today'?s|yesterday|this week|this month|this year|right now|as of today|up to date|current|currently|news|headlines|headline|aaj ki khabar|taza khabar|taaza khabar|samachar)\b|ताजा खबर|समाचार/i;

const LIVE_DOMAIN_RE =
  /\b(score|scores|ipl|world cup|cricket match|election|union budget|ipo|nifty|sensex|share price|stock price|market cap|repo rate|who is the (?:current )?(?:pm|prime minister|president|ceo|cm|chief minister|governor|captain|coach)|who won|release date|launch price|price in india)\b/i;

const POST_CUTOFF_YEAR_RE = /\b(2025|2026|2027)\b/;

const TECH_BRAND_RE =
  /\b(openai|chatgpt|gpt|claude|anthropic|gemini|llama|deepseek|grok|perplexity|iphone|samsung|apple|google|microsoft|nvidia|tesla|rbi)\b/i;
const TECH_UPDATE_RE =
  /\b(update|updates|new|latest|model|models|version|release|released|launch|launched|announcement|announced|price|news)\b/i;

const CODING_OR_EVERGREEN_RE =
  /\b(write a (?:function|script|code|program|essay|email|letter|resume|poem)|explain (?:closures|promises|hoisting|recursion|oop|sql|rest|api)|fix this (?:bug|error|code)|debug|refactor|react state|useState|useEffect|useCallback|sql query|regex|algorithm|data structure|solve for|derivative|integral|translate)\b/i;

const WEATHER_FILLER_RE =
  /\b(the|my|city|today|tomorrow|now|right|currently|aaj|kal|abhi|kaisa|kaisi|kitna|kitni|kya|hai|please|pls|tell|me|what|is|of|in|at|for|weather|temperature|temp|forecast|mausam|tapman|ka|ki|ke|mein)\b/gi;

/* ---------------- Clock Helper ---------------- */

/**
 * Formats an authoritative server clock block in IST (and user's custom IANA timezone if valid)
 * so the model never hallucinates stale training-cutoff dates.
 */
export function getLiveDateTimeBlock(user = null, { isVoiceMode = false } = {}) {
  const now = new Date();
  const istHuman = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(now);
  const istIsoDate = getIstDayKey(now);

  let customTzLine = '';
  const userTz = String(user?.profile?.settings?.timezone || '').trim();
  if (userTz && userTz.includes('/') && userTz !== 'Asia/Kolkata') {
    try {
      const customFormatted = new Intl.DateTimeFormat('en-IN', {
        timeZone: userTz,
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }).format(now);
      customTzLine = `\n- User Timezone (${userTz}): ${customFormatted}`;
    } catch {
      // Ignore non-IANA display strings such as "India (GMT+5:30)"
    }
  }

  if (isVoiceMode) {
    return (
      `LIVE CLOCK (authoritative): ${istHuman} IST (${istIsoDate}).${customTzLine}\n` +
      'Always use this exact current date and time if asked about today.'
    );
  }

  return [
    'CURRENT LIVE DATE & TIME (authoritative server clock — ALWAYS trust this over your training knowledge cutoff):',
    `- Current IST Date & Time: ${istHuman} (Asia/Kolkata, ${istIsoDate})${customTzLine}`,
    `- UTC: ${now.toISOString()}`,
    "- Whenever asked for today's date, day of the week, current month/year, or current time, answer directly and confidently from this clock.",
  ].join('\n');
}

/* ---------------- Cache & Daily Quota ---------------- */

function getCache(key, category) {
  const entry = realtimeCache.get(key);
  if (!entry) return null;
  const ttl = CACHE_TTL_MS[category] ?? 10 * 60_000;
  if (Date.now() - entry.ts > ttl) {
    realtimeCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCache(key, value) {
  if (realtimeCache.has(key)) realtimeCache.delete(key);
  if (realtimeCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = realtimeCache.keys().next().value;
    if (oldest) realtimeCache.delete(oldest);
  }
  realtimeCache.set(key, { ts: Date.now(), value });
}

function getTavilyQuotaKey({ userId, ip }) {
  const actor = userId ? `user:${userId}` : `guest:${ip || 'anon'}`;
  return `${actor}:${getIstDayKey()}`;
}

function canUseTavily({ userId, planId, ip }) {
  if (!env.TAVILY_API_KEY) return false;
  const limit = planId ? getPlanConfig(planId).limits.dailyWebSearches : 2;
  const key = getTavilyQuotaKey({ userId, ip });
  const used = tavilyDailyUsage.get(key) || 0;
  return used < limit;
}

function recordTavilyUse({ userId, ip }) {
  const key = getTavilyQuotaKey({ userId, ip });
  if (!tavilyDailyUsage.has(key) && tavilyDailyUsage.size >= TAVILY_TRACK_MAX_ENTRIES) {
    const oldest = tavilyDailyUsage.keys().next().value;
    if (oldest) tavilyDailyUsage.delete(oldest);
  }
  tavilyDailyUsage.set(key, (tavilyDailyUsage.get(key) || 0) + 1);
}

/* ---------------- Text / Entity Helpers ---------------- */

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function normalizeCityCandidate(raw) {
  let cleaned = String(raw || '')
    .replace(/[?!.,;:'"()[\]]/g, ' ')
    .replace(WEATHER_FILLER_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  if (CITY_ALIASES[lower]) return CITY_ALIASES[lower];

  // Check multi-word or trailing alias matches
  const words = lower.split(' ').filter(Boolean);
  for (const w of words) {
    if (CITY_ALIASES[w]) return CITY_ALIASES[w];
  }

  return words
    .slice(0, 3)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function extractCityForWeather(message) {
  const text = String(message || '').trim();
  const patterns = [
    /(?:weather|temperature|temp|forecast|aqi|mausam|tapman)\s+(?:of|in|at|for)\s+(?:the\s+)?([a-zA-Z\s.-]{2,45})/i,
    /(?:in|at|of|for)\s+(?:the\s+)?([a-zA-Z\s.-]{2,45})\s+(?:weather|temperature|temp|forecast|mausam|tapman)/i,
    /([a-zA-Z\s.-]{2,35})\s+(?:ka|ki|ke|me|mein)\s+(?:mausam|tapman|temperature|weather)/i,
    /([a-zA-Z\s.-]{2,35})\s+(?:weather|temperature|temp|forecast|mausam|tapman)/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) {
      const city = normalizeCityCandidate(m[1]);
      if (city && city.length >= 2) return city;
    }
  }

  // Last check: explicit city alias anywhere in message
  const lower = text.toLowerCase();
  for (const [alias, canonical] of Object.entries(CITY_ALIASES)) {
    if (alias.length >= 3 && new RegExp(`\\b${alias.replace(/\s+/g, '\\s+')}\\b`, 'i').test(lower)) {
      return canonical;
    }
  }

  return '';
}

function extractMetalsCity(message) {
  const lower = String(message || '').toLowerCase();
  for (const city of INDIA_CITIES_FOR_METALS) {
    if (new RegExp(`\\b${city.replace(/\s+/g, '\\s+')}\\b`, 'i').test(lower)) {
      return CITY_ALIASES[city] || city.charAt(0).toUpperCase() + city.slice(1);
    }
  }
  return '';
}

function extractCurrencyPair(message) {
  const text = String(message || '');
  const found = [];
  for (const c of CURRENCY_PATTERNS) {
    const m = c.re.exec(text);
    if (m) {
      found.push({ code: c.code, index: m.index });
    }
  }
  if (found.length === 0) return null;
  found.sort((a, b) => a.index - b.index);

  const uniqueCodes = [];
  for (const item of found) {
    if (!uniqueCodes.includes(item.code)) uniqueCodes.push(item.code);
  }

  const from = uniqueCodes[0];
  let to = uniqueCodes[1] || '';
  if (!to) {
    to = from === 'INR' ? 'USD' : 'INR';
  }
  if (!from || !to || from === to) return null;

  let amount = 1;
  const amtBeforeFirst = text.match(/(\d+(?:\.\d+)?)\s*(?:usd|inr|eur|gbp|aed|jpy|cad|aud|sgd|chf|cny|sar|doll[ae]rs?|rup(?:ee|ie|ay|iy)[ae]?s?|euros?|pounds?|dirhams?)/i);
  if (amtBeforeFirst?.[1]) {
    const parsed = Number.parseFloat(amtBeforeFirst[1]);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1e12) {
      amount = parsed;
    }
  }

  return { amount, from, to };
}

function extractCryptoIds(message) {
  const text = String(message || '');
  const hasCryptoContext = CRYPTO_CONTEXT_RE.test(text);
  const ids = [];

  for (const coin of CRYPTO_PATTERNS) {
    if (coin.re.test(text) || (hasCryptoContext && coin.shortRe && coin.shortRe.test(text))) {
      ids.push(coin.id);
    }
  }

  if (ids.length === 0 && /\bcrypto(?:currency)?\s+(?:price|prices|rate|rates|market)\b/i.test(text)) {
    return ['bitcoin', 'ethereum'];
  }
  return ids;
}

function buildCleanSearchQuery(raw) {
  const cleaned = String(raw || '')
    .replace(/[?!.,;:'"()[\]]/g, ' ')
    .replace(
      /\b(?:what is|what are|tell me|can you|could you|please|as of today|right now|about|give me|check|please tell|batao|kya hai|kitna hai|currently)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  const base = cleaned || String(raw || '').replace(/[?!]+/g, ' ').replace(/\s+/g, ' ').trim();
  return base.split(' ').slice(0, 12).join(' ');
}

/* ---------------- Intent Classifier ---------------- */

export function detectRealtimeIntent(message) {
  const text = String(message || '').trim();
  if (text.length < 4) return null;

  const hasExplicitLiveOverride =
    WEATHER_TRIGGER_RE.test(text) ||
    (METALS_ITEM_RE.test(text) && (METALS_PRICE_RE.test(text) || METALS_KARAT_RE.test(text))) ||
    (DATETIME_RE.test(text) && !NON_CLOCK_DOMAIN_RE.test(text)) ||
    POST_CUTOFF_YEAR_RE.test(text) ||
    /\b(gold price|bitcoin|usd in inr|doll[ae]r|as of today|latest.*(?:update|release|model|version|news))\b/i.test(text);

  if (CODING_OR_EVERGREEN_RE.test(text) && !hasExplicitLiveOverride) {
    return null;
  }

  // a. Weather
  if (WEATHER_TRIGGER_RE.test(text)) {
    return {
      category: 'weather',
      city: extractCityForWeather(text),
      needsNetwork: true,
    };
  }

  // b. Metals (Indian Gold & Silver)
  if (METALS_ITEM_RE.test(text) && (METALS_PRICE_RE.test(text) || METALS_KARAT_RE.test(text))) {
    return {
      category: 'metals',
      city: extractMetalsCity(text),
      includeSilver: /\b(silver|chandi|चांदी)\b/i.test(text),
      needsNetwork: true,
    };
  }

  // c. Crypto (checked before currency so "bitcoin price in inr" goes to CoinGecko, which returns both INR & USD)
  const coinIds = extractCryptoIds(text);
  if (coinIds.length > 0) {
    return {
      category: 'crypto',
      coinIds: coinIds.slice(0, 5),
      needsNetwork: true,
    };
  }

  // d. Currency
  if (CURRENCY_CONTEXT_RE.test(text)) {
    const pair = extractCurrencyPair(text);
    if (pair) {
      return {
        category: 'currency',
        ...pair,
        needsNetwork: true,
      };
    }
  }

  // e. Date & Time (clock-only, 0 network calls — never swallow price/weather/news follow-ups)
  if (DATETIME_RE.test(text) && !NON_CLOCK_DOMAIN_RE.test(text)) {
    return {
      category: 'datetime',
      needsNetwork: false,
    };
  }

  // f. News & Web Search
  const isNews = RECENCY_RE.test(text) || LIVE_DOMAIN_RE.test(text);
  const isTechUpdate = TECH_BRAND_RE.test(text) && TECH_UPDATE_RE.test(text);
  if (isNews || isTechUpdate || POST_CUTOFF_YEAR_RE.test(text)) {
    return {
      category: 'news_and_web',
      query: buildCleanSearchQuery(text),
      rawQuery: text,
      isNews: RECENCY_RE.test(text) || isTechUpdate,
      needsNetwork: true,
    };
  }

  return null;
}

export function isLikelyRealtimeFollowUp(message) {
  const text = String(message || '').trim();
  if (!text || text.length > 160) return false;
  return FOLLOW_UP_CUE_RE.test(text);
}

function isVagueFollowUpIntent(message, intent) {
  if (!intent) return true;
  if (intent.category !== 'news_and_web') return false;
  if (!isLikelyRealtimeFollowUp(message)) return false;
  if (TECH_BRAND_RE.test(message) || LIVE_DOMAIN_RE.test(message)) return false;

  const subjectWords = String(intent.query || '')
    .toLowerCase()
    .split(/[^a-z0-9\u0900-\u097f]+/)
    .filter((w) => w.length >= 2 && !GENERIC_FOLLOWUP_WORDS.has(w));
  return subjectWords.length <= 2;
}

function resolveFollowUpIntent(message, history) {
  const list = Array.isArray(history) ? history : [];
  if (list.length === 0) return null;

  const currentNorm = String(message || '').trim().toLowerCase();
  let scannedUsers = 0;
  let prevIntent = null;

  for (let i = list.length - 1; i >= 0 && scannedUsers < 4; i--) {
    const item = list[i];
    if (item?.role !== 'user') continue;
    const prevText = String(item?.content ?? item?.text ?? '').trim();
    if (!prevText || prevText.toLowerCase() === currentNorm) continue;
    scannedUsers += 1;

    const candidate = detectRealtimeIntent(prevText);
    if (candidate && candidate.needsNetwork !== false) {
      prevIntent = candidate;
      break;
    }
  }

  if (!prevIntent) return null;

  const text = String(message || '').trim();
  if (prevIntent.category === 'currency') {
    const next = { ...prevIntent };
    const mentionedCodes = [];
    for (const c of CURRENCY_PATTERNS) {
      if (c.re.test(text) && !mentionedCodes.includes(c.code)) {
        mentionedCodes.push(c.code);
      }
    }
    if (mentionedCodes.length === 1 && mentionedCodes[0] !== next.to) {
      next.from = mentionedCodes[0];
    } else if (mentionedCodes.length >= 2) {
      next.from = mentionedCodes[0];
      next.to = mentionedCodes[1];
    }
    const amtMatch = text.match(/\b(?:for|of|convert)?\s*(\d+(?:\.\d+)?)\b(?!\s*k\b)/i);
    if (amtMatch?.[1]) {
      const n = Number.parseFloat(amtMatch[1]);
      if (Number.isFinite(n) && n > 0 && n <= 1e12 && ![2025, 2026, 2027].includes(n)) {
        next.amount = n;
      }
    }
    return next;
  }

  if (prevIntent.category === 'weather') {
    const nextCity = extractCityForWeather(text) || normalizeCityCandidate(text);
    return {
      ...prevIntent,
      city: nextCity && nextCity.length >= 2 ? nextCity : prevIntent.city,
    };
  }

  if (prevIntent.category === 'metals') {
    const nextCity = extractMetalsCity(text);
    return {
      ...prevIntent,
      city: nextCity || prevIntent.city,
      includeSilver: prevIntent.includeSilver || /\b(silver|chandi|चांदी)\b/i.test(text),
    };
  }

  if (prevIntent.category === 'crypto') {
    const coinIds = extractCryptoIds(text);
    return {
      ...prevIntent,
      coinIds: coinIds.length ? coinIds.slice(0, 5) : prevIntent.coinIds,
    };
  }

  if (prevIntent.category === 'news_and_web') {
    const extra = buildCleanSearchQuery(text);
    const combined = extra ? `${prevIntent.query} ${extra}`.trim() : prevIntent.query;
    return {
      ...prevIntent,
      query: combined.split(/\s+/).slice(0, 12).join(' '),
    };
  }

  return prevIntent;
}

/* ---------------- HTTP Connectors ---------------- */

async function fetchJsonSafe(url, { timeoutMs = 3500, headers = {}, method = 'GET', body } = {}) {
  try {
    const res = await fetch(url, {
      method,
      headers: { ...COMMON_HEADERS, ...headers },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchTextSafe(url, { timeoutMs = 3500, headers = {} } = {}) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...COMMON_HEADERS, ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function fetchTavily(query, { isNews = false, timeoutMs = 3500, userId, planId, ip } = {}) {
  if (!query || !canUseTavily({ userId, planId, ip })) return null;
  try {
    const data = await fetchJsonSafe('https://api.tavily.com/search', {
      method: 'POST',
      timeoutMs,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: env.TAVILY_API_KEY,
        query,
        search_depth: 'basic',
        topic: isNews ? 'news' : 'general',
        max_results: 5,
        include_answer: true,
      }),
    });
    if (!data || (!data.answer && !Array.isArray(data.results))) return null;
    recordTavilyUse({ userId, ip });
    return {
      answer: String(data.answer || '').trim(),
      results: (data.results || [])
        .filter((r) => r?.title || r?.content)
        .slice(0, 5)
        .map((r) => ({
          title: String(r.title || 'Web Source').trim(),
          url: String(r.url || '').trim(),
          snippet: String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 320),
          publishedDate: String(r.published_date || '').trim(),
          source: 'Tavily Web Search',
        })),
    };
  } catch {
    return null;
  }
}

async function fetchSearxng(query, timeoutMs = 3500) {
  if (!query || !env.SEARXNG_URL) return null;
  const url = `${env.SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json&language=en-IN`;
  const data = await fetchJsonSafe(url, { timeoutMs });
  if (!Array.isArray(data?.results) || data.results.length === 0) return null;
  return data.results.slice(0, 5).map((r) => ({
    title: String(r.title || 'Search Result').trim(),
    url: String(r.url || '').trim(),
    snippet: String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    publishedDate: String(r.publishedDate || '').trim(),
    source: 'SearXNG',
  }));
}

async function fetchGoogleNewsRss(query, { timeoutMs = 3500, maxItems = 5, when = '' } = {}) {
  if (!query) return [];
  const fullQ = when ? `${query} when:${when}` : query;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(fullQ)}&hl=en-IN&gl=IN&ceid=IN:en`;
  const xml = await fetchTextSafe(url, { timeoutMs });
  if (!xml) return [];

  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let match;
  while ((match = itemRe.exec(xml))) {
    const block = match[1];
    const readTag = (tag) => {
      const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return decodeXmlEntities((m?.[1] || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());
    };
    const title = readTag('title');
    const link = readTag('link');
    const pubDate = readTag('pubDate');
    const source = readTag('source') || 'Google News';
    if (!title) continue;
    const ts = Date.parse(pubDate) || 0;
    items.push({ title, url: link, pubDate, ts, source });
  }

  items.sort((a, b) => b.ts - a.ts);
  return items.slice(0, maxItems);
}

async function fetchWikipediaSummary(query, timeoutMs = 3000) {
  if (!query) return null;
  const searchUrl =
    `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=1&namespace=0&format=json`;
  const open = await fetchJsonSafe(searchUrl, { timeoutMs });
  const title = Array.isArray(open?.[1]) ? open[1][0] : '';
  if (!title) return null;

  const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
  const data = await fetchJsonSafe(summaryUrl, { timeoutMs });
  if (!data?.extract) return null;
  return {
    title: data.title || title,
    url: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`,
    snippet: String(data.extract).slice(0, 420),
    source: 'Wikipedia',
  };
}

async function fetchWeather(city, { timeoutMs = 3500, userId, planId, ip } = {}) {
  if (!city) return { missingCity: true };

  // 1. WeatherAPI.com (commercial free tier)
  if (env.WEATHERAPI_KEY) {
    const url =
      `https://api.weatherapi.com/v1/forecast.json?key=${encodeURIComponent(env.WEATHERAPI_KEY)}&q=${encodeURIComponent(city)}&days=1&aqi=yes`;
    const d = await fetchJsonSafe(url, { timeoutMs });
    if (d?.current && d?.location) {
      const day = d.forecast?.forecastday?.[0]?.day;
      return {
        provider: 'WeatherAPI',
        location: `${d.location.name}${d.location.region ? `, ${d.location.region}` : ''}, ${d.location.country}`,
        tempC: d.current.temp_c,
        tempF: d.current.temp_f,
        feelsLikeC: d.current.feelslike_c,
        condition: d.current.condition?.text || '',
        humidity: d.current.humidity,
        windKph: d.current.wind_kph,
        minC: day?.mintemp_c,
        maxC: day?.maxtemp_c,
        sourceUrl: 'https://www.weatherapi.com/',
      };
    }
  }

  // 2. Open-Meteo Commercial Plan (optional if key provided)
  if (env.OPEN_METEO_API_KEY) {
    const geoUrl =
      `https://customer-geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&apikey=${encodeURIComponent(env.OPEN_METEO_API_KEY)}`;
    const geo = await fetchJsonSafe(geoUrl, { timeoutMs });
    const loc = geo?.results?.[0];
    if (loc?.latitude != null && loc?.longitude != null) {
      const wxUrl =
        `https://customer-api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&apikey=${encodeURIComponent(env.OPEN_METEO_API_KEY)}`;
      const wx = await fetchJsonSafe(wxUrl, { timeoutMs });
      if (wx?.current) {
        return {
          provider: 'Open-Meteo Commercial',
          location: `${loc.name}${loc.admin1 ? `, ${loc.admin1}` : ''}, ${loc.country || ''}`.trim(),
          tempC: wx.current.temperature_2m,
          feelsLikeC: wx.current.apparent_temperature,
          humidity: wx.current.relative_humidity_2m,
          windKph: wx.current.wind_speed_10m,
          minC: wx.daily?.temperature_2m_min?.[0],
          maxC: wx.daily?.temperature_2m_max?.[0],
          condition: 'Live meteorological reading',
          sourceUrl: 'https://open-meteo.com/',
        };
      }
    }
  }

  // 3. wttr.in fallback (works with 0 keys)
  const wttrUrl = `https://wttr.in/${encodeURIComponent(city)}?format=j1`;
  const wttr = await fetchJsonSafe(wttrUrl, { timeoutMs });
  const cc = wttr?.current_condition?.[0];
  const area = wttr?.nearest_area?.[0];
  if (cc && area) {
    const cityName = area.areaName?.[0]?.value || city;
    const region = area.region?.[0]?.value || '';
    const country = area.country?.[0]?.value || '';
    const day = wttr.weather?.[0];
    return {
      provider: 'wttr.in',
      location: [cityName, region, country].filter(Boolean).join(', '),
      tempC: cc.temp_C,
      tempF: cc.temp_F,
      feelsLikeC: cc.FeelsLikeC,
      condition: cc.weatherDesc?.[0]?.value || '',
      humidity: cc.humidity,
      windKph: cc.windspeedKmph,
      minC: day?.mintempC,
      maxC: day?.maxtempC,
      observedAt: cc.observation_time || '',
      sourceUrl: `https://wttr.in/${encodeURIComponent(cityName)}`,
    };
  }

  // 4. Tavily fallback if weather provider failed
  const tavily = await fetchTavily(`${city} current weather temperature today`, {
    isNews: false,
    timeoutMs,
    userId,
    planId,
    ip,
  });
  if (tavily) return { provider: 'Tavily', tavily };

  return null;
}

async function fetchCurrency({ from, to }, timeoutMs = 3500) {
  const erUrl = `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`;
  const frankUrl = `https://api.frankfurter.app/latest?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

  const [erRes, frankRes] = await Promise.allSettled([
    fetchJsonSafe(erUrl, { timeoutMs }),
    fetchJsonSafe(frankUrl, { timeoutMs }),
  ]);

  const erRaw = erRes.status === 'fulfilled' ? erRes.value : null;
  const erRate = erRaw?.rates?.[to];
  const er =
    erRaw?.result === 'success' && Number.isFinite(Number(erRate)) && Number(erRate) > 0
      ? {
          provider: 'ExchangeRate-API',
          from,
          to,
          unitRate: Number(erRate),
          date: erRaw.time_last_update_utc || getIstDayKey(),
          ts: Date.parse(erRaw.time_last_update_utc || '') || 0,
          sourceUrl: 'https://www.exchangerate-api.com/',
        }
      : null;

  const frankRaw = frankRes.status === 'fulfilled' ? frankRes.value : null;
  const frankRate = frankRaw?.rates?.[to];
  const frank =
    Number.isFinite(Number(frankRate)) && Number(frankRate) > 0
      ? {
          provider: 'Frankfurter (ECB reference)',
          from,
          to,
          unitRate: Number(frankRate),
          date: frankRaw.date || getIstDayKey(),
          ts: Date.parse(frankRaw.date || '') || 0,
          sourceUrl: 'https://www.frankfurter.app/',
        }
      : null;

  if (!er && !frank) return null;

  const primary = er && (!frank || er.ts >= frank.ts) ? er : frank;
  const secondary = primary === er ? frank : er;

  return {
    ...primary,
    secondary: secondary || null,
  };
}

async function fetchCrypto(coinIds, timeoutMs = 3500) {
  if (!Array.isArray(coinIds) || coinIds.length === 0) return null;
  const url =
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinIds.join(','))}&vs_currencies=inr,usd&include_24hr_change=true&include_last_updated_at=true`;
  const headers = env.COINGECKO_API_KEY ? { 'x-cg-demo-api-key': env.COINGECKO_API_KEY } : {};
  const data = await fetchJsonSafe(url, { timeoutMs, headers });
  if (!data || typeof data !== 'object') return null;

  const entries = [];
  for (const id of coinIds) {
    const row = data[id];
    if (row && (row.inr != null || row.usd != null)) {
      const label = CRYPTO_PATTERNS.find((c) => c.id === id)?.label || id;
      entries.push({
        id,
        label,
        inr: row.inr,
        usd: row.usd,
        change24hInr: row.inr_24h_change,
        change24hUsd: row.usd_24h_change,
        updatedAt: row.last_updated_at ? new Date(row.last_updated_at * 1000).toISOString() : '',
      });
    }
  }
  return entries.length ? entries : null;
}

async function fetchMetals({ city = '', includeSilver = false }, { timeoutMs = 3500, userId, planId, ip } = {}) {
  const goldQuery = `India gold rate 24K 22K per 10 grams${city ? ` ${city}` : ''}`;
  const ibjaQuery = `IBJA gold rate 24K 22K India`;

  const [xauRes, xagRes, fxRes, tavilyRes, rssPrimary, rssIbja] = await Promise.allSettled([
    fetchJsonSafe('https://api.gold-api.com/price/XAU', { timeoutMs }),
    includeSilver
      ? fetchJsonSafe('https://api.gold-api.com/price/XAG', { timeoutMs })
      : Promise.resolve(null),
    fetchCurrency({ from: 'USD', to: 'INR' }, timeoutMs),
    fetchTavily(`India IBJA gold rate today 24K 22K per 10 grams${city ? ` ${city}` : ''}`, {
      isNews: false,
      timeoutMs,
      userId,
      planId,
      ip,
    }),
    fetchGoogleNewsRss(goldQuery, { timeoutMs, maxItems: 5, when: '3d' }),
    fetchGoogleNewsRss(ibjaQuery, { timeoutMs, maxItems: 4, when: '7d' }),
  ]);

  const xau = xauRes.status === 'fulfilled' ? xauRes.value : null;
  const xag = xagRes.status === 'fulfilled' ? xagRes.value : null;
  const fx = fxRes.status === 'fulfilled' ? fxRes.value : null;
  const tavily = tavilyRes.status === 'fulfilled' ? tavilyRes.value : null;
  const newsA = rssPrimary.status === 'fulfilled' ? rssPrimary.value : [];
  const newsB = rssIbja.status === 'fulfilled' ? rssIbja.value : [];

  // Deduplicate headlines by normalized title and keep newest first
  const seenTitles = new Set();
  const headlines = [...newsA, ...newsB]
    .filter((item) => {
      const k = item.title.toLowerCase().slice(0, 70);
      if (seenTitles.has(k)) return false;
      seenTitles.add(k);
      return true;
    })
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 5);

  if (!xau && !tavily && headlines.length === 0) return null;
  return { xau, xag, fx, tavily, headlines, city };
}

/* ---------------- Context Formatters ---------------- */

function trimBlock(lines, sources, forVoice) {
  let block = lines.filter(Boolean).join('\n');
  if (forVoice) {
    block = block.replace(/https?:\/\/\S+/g, '').replace(/[ ]{2,}/g, ' ').trim();
  }
  if (block.length > MAX_CONTEXT_CHARS) {
    block = `${block.slice(0, MAX_CONTEXT_CHARS - 3)}...`;
  }
  return { block, sources: sources.filter((s) => s?.url).slice(0, 5) };
}

function formatWeatherContext(data, forVoice) {
  if (data.missingCity) {
    return {
      block:
        'LIVE WEATHER STATUS: The user asked about weather/temperature without specifying a city. Politely ask which city they want the live weather for (or use a city from earlier in the current conversation if one is already established). Never say you lack real-time weather access.',
      sources: [],
    };
  }
  if (data.tavily) {
    return formatWebSearchContext({ tavily: data.tavily, headlines: [], searx: null, wiki: null }, forVoice);
  }

  const lines = [
    `LIVE WEATHER DATA (${data.provider}):`,
    `- Location: ${data.location}`,
    `- Current Temperature: ${data.tempC}°C${data.tempF != null ? ` (${data.tempF}°F)` : ''}${data.feelsLikeC != null ? `, Feels like: ${data.feelsLikeC}°C` : ''}`,
    data.condition ? `- Condition: ${data.condition}` : '',
    data.humidity != null ? `- Humidity: ${data.humidity}%` : '',
    data.windKph != null ? `- Wind: ${data.windKph} km/h` : '',
    data.minC != null && data.maxC != null ? `- Today's Min / Max: ${data.minC}°C / ${data.maxC}°C` : '',
    !forVoice && data.sourceUrl ? `- Source: ${data.sourceUrl}` : '',
  ];
  const sources = data.sourceUrl ? [{ title: `${data.provider} Weather`, url: data.sourceUrl, source: data.provider }] : [];
  return trimBlock(lines, sources, forVoice);
}

function formatCurrencyContext(data, amount, forVoice) {
  const fmtRate = (r) => (r < 1 ? Number(r.toFixed(6)) : Number(r.toFixed(4)));
  const convertedRaw = amount * data.unitRate;
  const converted = convertedRaw >= 1 ? Number(convertedRaw.toFixed(2)) : Number(convertedRaw.toFixed(6));
  const inverseRate = fmtRate(1 / data.unitRate);

  const lines = [
    `LIVE EXCHANGE RATE (${data.provider}, updated: ${data.date}):`,
    `- 1 ${data.from} = ${fmtRate(data.unitRate)} ${data.to}`,
    `- Inverse: 1 ${data.to} = ${inverseRate} ${data.from}`,
    amount !== 1 ? `- ${amount} ${data.from} = ${converted} ${data.to}` : '',
    data.secondary
      ? `- Secondary Comparison (${data.secondary.provider}, ${data.secondary.date}): 1 ${data.from} = ${fmtRate(data.secondary.unitRate)} ${data.to}`
      : '',
    "- Note: This is today's latest daily mid-market reference rate (live bank or forex broker tick rates may vary by a few paise).",
    !forVoice && data.sourceUrl ? `- Source: ${data.sourceUrl}` : '',
  ];
  const sources = [{ title: data.provider, url: data.sourceUrl, source: data.provider }];
  if (data.secondary?.sourceUrl) {
    sources.push({ title: data.secondary.provider, url: data.secondary.sourceUrl, source: data.secondary.provider });
  }
  return trimBlock(lines, sources, forVoice);
}

function formatCryptoContext(entries, forVoice) {
  const lines = ['LIVE CRYPTOCURRENCY PRICES (CoinGecko):'];
  for (const e of entries) {
    const chgUsd = Number.isFinite(e.change24hUsd) ? ` (24h: ${e.change24hUsd >= 0 ? '+' : ''}${e.change24hUsd.toFixed(2)}%)` : '';
    const inrStr = e.inr != null ? `₹${Number(e.inr).toLocaleString('en-IN')}` : 'N/A';
    const usdStr = e.usd != null ? `$${Number(e.usd).toLocaleString('en-US')}` : 'N/A';
    lines.push(`- ${e.label}: ${inrStr} INR | ${usdStr} USD${chgUsd}${e.updatedAt ? ` [updated ${e.updatedAt}]` : ''}`);
  }
  const url = 'https://www.coingecko.com/';
  if (!forVoice) lines.push(`- Source: ${url}`);
  return trimBlock(lines, [{ title: 'CoinGecko Live Crypto Prices', url, source: 'CoinGecko' }], forVoice);
}

function formatMetalsContext(data, forVoice) {
  const GRAMS_PER_TROY_OZ = 31.1034768;
  const lines = [`LIVE GOLD & BULLION MARKET DATA${data.city ? ` (Focus: ${data.city}, India)` : ' (India)'}:`];
  const sources = [];

  if (data.xau?.price != null) {
    const spotUsdOz = Number(data.xau.price);
    let inrSegment = '';
    if (data.fx?.unitRate) {
      const inrPer10g24k = Math.round((spotUsdOz * data.fx.unitRate * 10) / GRAMS_PER_TROY_OZ);
      const inrPer10g22k = Math.round(inrPer10g24k * (22 / 24));
      inrSegment = ` ≈ ₹${inrPer10g24k.toLocaleString('en-IN')} / 10g (24K spot) | ₹${inrPer10g22k.toLocaleString('en-IN')} / 10g (22K spot) at ₹${data.fx.unitRate}/USD`;
    }
    lines.push(
      `- International Spot Benchmark (XAU, updated ${data.xau.updatedAt || 'live'}): $${spotUsdOz.toFixed(2)} / troy oz${inrSegment}`
    );
    lines.push(
      '  (Important: International spot price excludes India customs/import duty, 3% GST, and jeweller making charges; Indian retail 24K/22K prices are typically higher.)'
    );
    sources.push({ title: 'Live Spot Gold (XAU)', url: 'https://gold-api.com/', source: 'Gold-API' });
  }

  if (data.xag?.price != null) {
    const agUsdOz = Number(data.xag.price);
    let agInrSegment = '';
    if (data.fx?.unitRate) {
      const inrPerKg = Math.round((agUsdOz * data.fx.unitRate * 1000) / GRAMS_PER_TROY_OZ);
      agInrSegment = ` ≈ ₹${inrPerKg.toLocaleString('en-IN')} / kg spot`;
    }
    lines.push(`- International Spot Silver (XAG): $${agUsdOz.toFixed(2)} / troy oz${agInrSegment}`);
  }

  if (data.tavily?.answer) {
    lines.push(`- Web Summary (India / IBJA): ${data.tavily.answer}`);
  }
  if (data.tavily?.results?.length) {
    lines.push('- Latest India Gold Search Results:');
    for (const r of data.tavily.results.slice(0, 4)) {
      lines.push(`  • ${r.title}${r.publishedDate ? ` (${r.publishedDate})` : ''}: ${r.snippet}${!forVoice && r.url ? ` [${r.url}]` : ''}`);
      if (r.url) sources.push({ title: r.title, url: r.url, source: r.source });
    }
  }

  if (data.headlines?.length) {
    lines.push('- Recent India Gold Market & IBJA Headlines (Google News en-IN):');
    for (const h of data.headlines) {
      lines.push(`  • [${h.pubDate || 'Recent'}] ${h.title}${!forVoice && h.url ? ` (${h.url})` : ''}`);
      if (h.url) sources.push({ title: h.title, url: h.url, source: h.source });
    }
  }

  return trimBlock(lines, sources, forVoice);
}

function formatWebSearchContext({ tavily, searx, headlines, wiki }, forVoice) {
  const lines = ['LIVE WEB & NEWS SEARCH RESULTS:'];
  const sources = [];

  if (tavily?.answer) {
    lines.push(`- Direct Web Summary: ${tavily.answer}`);
  }
  if (tavily?.results?.length) {
    lines.push('- Tavily Live Web Sources:');
    for (const r of tavily.results) {
      lines.push(`  • ${r.title}${r.publishedDate ? ` (${r.publishedDate})` : ''}: ${r.snippet}${!forVoice && r.url ? ` [${r.url}]` : ''}`);
      if (r.url) sources.push({ title: r.title, url: r.url, source: r.source });
    }
  }
  if (Array.isArray(searx) && searx.length) {
    lines.push('- SearXNG Search Results:');
    for (const r of searx) {
      lines.push(`  • ${r.title}: ${r.snippet}${!forVoice && r.url ? ` [${r.url}]` : ''}`);
      if (r.url) sources.push({ title: r.title, url: r.url, source: r.source });
    }
  }
  if (Array.isArray(headlines) && headlines.length) {
    lines.push('- Latest News Headlines (Google News en-IN, newest first):');
    for (const h of headlines) {
      lines.push(`  • [${h.pubDate || 'Recent'}] ${h.title}${!forVoice && h.url ? ` (${h.url})` : ''}`);
      if (h.url) sources.push({ title: h.title, url: h.url, source: h.source });
    }
  }
  if (wiki) {
    lines.push(`- Wikipedia Reference (${wiki.title}): ${wiki.snippet}${!forVoice && wiki.url ? ` (${wiki.url})` : ''}`);
    if (wiki.url) sources.push({ title: wiki.title, url: wiki.url, source: wiki.source });
  }

  if (lines.length === 1) return { block: '', sources: [] };
  return trimBlock(lines, sources, forVoice);
}

/* ---------------- Main Orchestrator ---------------- */

export async function fetchRealtimeContext({
  message,
  history = [],
  user = null,
  planId = '',
  ip = '',
  forVoice = false,
  timeoutMs = 4000,
} = {}) {
  const empty = { used: false, category: null, contextBlock: '', sources: [], fetchedAt: null };
  try {
    let intent = detectRealtimeIntent(message);
    if ((!intent || isVagueFollowUpIntent(message, intent)) && Array.isArray(history) && history.length > 0) {
      const followUpIntent = resolveFollowUpIntent(message, history);
      if (followUpIntent) intent = followUpIntent;
    }
    if (!intent || intent.needsNetwork === false) {
      return { ...empty, category: intent?.category || null };
    }

    const t0 = Date.now();
    const effectivePlanId = planId || user?.plan || 'free';
    const userId = user?.id || user?._id || null;

    let cacheKey = '';
    if (intent.category === 'weather') cacheKey = `weather:${(intent.city || 'missing').toLowerCase()}`;
    else if (intent.category === 'currency') cacheKey = `currency:${intent.from}:${intent.to}`;
    else if (intent.category === 'crypto') cacheKey = `crypto:${intent.coinIds.join(',')}`;
    else if (intent.category === 'metals') cacheKey = `metals:${(intent.city || 'in').toLowerCase()}:${intent.includeSilver ? 'ag' : 'au'}`;
    else cacheKey = `web:${intent.query.toLowerCase().slice(0, 120)}`;

    const cachedRaw = getCache(cacheKey, intent.category);
    let formatted = null;
    let wasCached = Boolean(cachedRaw);

    if (cachedRaw) {
      if (intent.category === 'weather') formatted = formatWeatherContext(cachedRaw, forVoice);
      else if (intent.category === 'currency') formatted = formatCurrencyContext(cachedRaw, intent.amount, forVoice);
      else if (intent.category === 'crypto') formatted = formatCryptoContext(cachedRaw, forVoice);
      else if (intent.category === 'metals') formatted = formatMetalsContext(cachedRaw, forVoice);
      else formatted = formatWebSearchContext(cachedRaw, forVoice);
    } else {
      let rawData = null;

      if (intent.category === 'weather') {
        rawData = await fetchWeather(intent.city, { timeoutMs, userId, planId: effectivePlanId, ip });
        if (rawData) {
          setCache(cacheKey, rawData);
          formatted = formatWeatherContext(rawData, forVoice);
        }
      } else if (intent.category === 'currency') {
        rawData = await fetchCurrency({ from: intent.from, to: intent.to }, timeoutMs);
        if (rawData) {
          setCache(cacheKey, rawData);
          formatted = formatCurrencyContext(rawData, intent.amount, forVoice);
        }
      } else if (intent.category === 'crypto') {
        rawData = await fetchCrypto(intent.coinIds, timeoutMs);
        if (rawData) {
          setCache(cacheKey, rawData);
          formatted = formatCryptoContext(rawData, forVoice);
        }
      } else if (intent.category === 'metals') {
        rawData = await fetchMetals(
          { city: intent.city, includeSilver: intent.includeSilver },
          { timeoutMs, userId, planId: effectivePlanId, ip }
        );
        if (rawData) {
          setCache(cacheKey, rawData);
          formatted = formatMetalsContext(rawData, forVoice);
        }
      } else if (intent.category === 'news_and_web') {
        const [tavilyRes, searxRes, rssRes] = await Promise.allSettled([
          fetchTavily(intent.query, { isNews: intent.isNews, timeoutMs, userId, planId: effectivePlanId, ip }),
          fetchSearxng(intent.query, timeoutMs),
          fetchGoogleNewsRss(intent.query, { timeoutMs, maxItems: 5 }),
        ]);

        const tavily = tavilyRes.status === 'fulfilled' ? tavilyRes.value : null;
        const searx = searxRes.status === 'fulfilled' ? searxRes.value : null;
        const headlines = rssRes.status === 'fulfilled' ? rssRes.value : [];

        const totalHits = (tavily?.results?.length || 0) + (searx?.length || 0) + headlines.length;
        const wiki = totalHits < 2 ? await fetchWikipediaSummary(intent.query, Math.min(timeoutMs, 2500)) : null;

        if (tavily || searx || headlines.length || wiki) {
          rawData = { tavily, searx, headlines, wiki };
          setCache(cacheKey, rawData);
          formatted = formatWebSearchContext(rawData, forVoice);
        }
      }
    }

    if (!formatted?.block) {
      return { ...empty, category: intent.category };
    }

    const ms = Date.now() - t0;
    console.log(
      `[Realtime] category=${intent.category} cached=${wasCached} sources=${formatted.sources.length} ms=${ms}`
    );

    return {
      used: true,
      category: intent.category,
      contextBlock: formatted.block,
      sources: formatted.sources,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.warn('[Realtime] context fetch skipped:', err?.message || err);
    return empty;
  }
}
