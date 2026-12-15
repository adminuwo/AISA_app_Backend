import crypto from 'crypto';
import axios from 'axios';
import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { detectLanguage } from '../utils/helpers.js';

const MAX_TTS_CHARS = 2500;
const MAX_CACHE_ENTRIES = 40;
const ttsCache = new Map();

const HINGLISH_WORD_RE =
  /\b(kya|kaise|kaisa|kaisi|hai|hain|hoon|hu|nahi|nahin|mujhe|mera|meri|mere|aap|aapka|aapki|aapke|tum|tumhara|apna|apni|kar|karo|karna|karein|karte|batao|bata|bataiye|dena|chahiye|aur|ka|ki|ke|ko|se|mein|main|accha|achha|theek|thik|samjhao|samajh|kahan|kab|kyun|kyu|bhai|yaar|dost|namaste|namaskar|shukriya|dhanyavaad|bilkul|zaroor|chalo|shuru|banaye|banao|banana|hoga|hogi|sakta|sakti|raha|rahi|rahe|bahut|bohot|yeh|woh|bhi|abhi|phir|yaad|rakhna|rupaye|rupaiye|paise|paisa)\b/gi;

export const DEFAULT_VOICE_ID = 'ananya';

export const AISA_VOICE_CATALOG = [
  {
    id: 'ananya',
    name: 'Ananya',
    gender: 'FEMALE',
    accent: 'Indian',
    tagline: 'Warm & Friendly',
    enVoice: 'en-IN-AnanyaNeural',
    hiVoice: 'hi-IN-AnanyaNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'aarav',
    name: 'Aarav',
    gender: 'MALE',
    accent: 'Indian',
    tagline: 'Calm & Confident',
    enVoice: 'en-IN-AaravNeural',
    hiVoice: 'hi-IN-AaravNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'kavya',
    name: 'Kavya',
    gender: 'FEMALE',
    accent: 'Indian',
    tagline: 'Bright & Energetic',
    enVoice: 'en-IN-KavyaNeural',
    hiVoice: 'hi-IN-KavyaNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'arjun',
    name: 'Arjun',
    gender: 'MALE',
    accent: 'Indian',
    tagline: 'Clear & Professional',
    enVoice: 'en-IN-ArjunNeural',
    hiVoice: 'hi-IN-ArjunNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'aarti',
    name: 'Aarti',
    gender: 'FEMALE',
    accent: 'Indian',
    tagline: 'Crisp & Expressive',
    enVoice: 'en-IN-AartiNeural',
    hiVoice: 'hi-IN-AartiNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'kunal',
    name: 'Kunal',
    gender: 'MALE',
    accent: 'Indian',
    tagline: 'Deep & Steady',
    enVoice: 'en-IN-KunalNeural',
    hiVoice: 'hi-IN-KunalNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'swara',
    name: 'Swara',
    gender: 'FEMALE',
    accent: 'Indian',
    tagline: 'Classic & Soft',
    enVoice: 'en-IN-NeerjaNeural',
    hiVoice: 'hi-IN-SwaraNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'rehaan',
    name: 'Rehaan',
    gender: 'MALE',
    accent: 'Indian',
    tagline: 'Smooth & Conversational',
    enVoice: 'en-IN-RehaanNeural',
    hiVoice: 'hi-IN-RehaanNeural',
    locale: 'en-IN',
    multilingual: false,
  },
  {
    id: 'ava',
    name: 'Ava',
    gender: 'FEMALE',
    accent: 'Global',
    tagline: 'Natural International',
    enVoice: 'en-US-AvaMultilingualNeural',
    hiVoice: 'en-US-AvaMultilingualNeural',
    locale: 'en-US',
    multilingual: true,
  },
  {
    id: 'andrew',
    name: 'Andrew',
    gender: 'MALE',
    accent: 'Global',
    tagline: 'Warm International',
    enVoice: 'en-US-AndrewMultilingualNeural',
    hiVoice: 'en-US-AndrewMultilingualNeural',
    locale: 'en-US',
    multilingual: true,
  },
];

const VOICE_CATALOG_BY_ID = new Map(AISA_VOICE_CATALOG.map((v) => [v.id, v]));

const LOCALE_VOICES = {
  hi: {
    locale: 'hi-IN',
    female: 'hi-IN-SwaraNeural',
    male: 'hi-IN-MadhurNeural',
  },
  en: {
    locale: 'en-IN',
    female: 'en-IN-NeerjaExpressiveNeural',
    femaleFallback: 'en-IN-NeerjaNeural',
    male: 'en-IN-PrabhatNeural',
  },
  mr: { locale: 'mr-IN', female: 'mr-IN-AarohiNeural', male: 'mr-IN-ManoharNeural' },
  bn: { locale: 'bn-IN', female: 'bn-IN-TanishaaNeural', male: 'bn-IN-BashkarNeural' },
  ta: { locale: 'ta-IN', female: 'ta-IN-PallaviNeural', male: 'ta-IN-ValluvarNeural' },
  te: { locale: 'te-IN', female: 'te-IN-ShrutiNeural', male: 'te-IN-MohanNeural' },
  gu: { locale: 'gu-IN', female: 'gu-IN-DhwaniNeural', male: 'gu-IN-NiranjanNeural' },
  pa: { locale: 'pa-IN', female: 'pa-IN-VaaniNeural', femaleFallback: 'hi-IN-SwaraNeural', male: 'pa-IN-OjasNeural' },
  kn: { locale: 'kn-IN', female: 'kn-IN-SapnaNeural', male: 'kn-IN-GaganNeural' },
  ml: { locale: 'ml-IN', female: 'ml-IN-SobhanaNeural', male: 'ml-IN-MidhunNeural' },
  sa: { locale: 'hi-IN', female: 'hi-IN-SwaraNeural', male: 'hi-IN-MadhurNeural' },
  ar: { locale: 'ar-SA', female: 'ar-SA-ZariyahNeural', male: 'ar-SA-HamedNeural' },
  es: { locale: 'es-ES', female: 'es-ES-ElviraNeural', male: 'es-ES-AlvaroNeural' },
  fr: { locale: 'fr-FR', female: 'fr-FR-DeniseNeural', male: 'fr-FR-HenriNeural' },
  de: { locale: 'de-DE', female: 'de-DE-KatjaNeural', male: 'de-DE-ConradNeural' },
  ru: { locale: 'ru-RU', female: 'ru-RU-SvetlanaNeural', male: 'ru-RU-DmitryNeural' },
  zh: { locale: 'zh-CN', female: 'zh-CN-XiaoxiaoNeural', male: 'zh-CN-YunxiNeural' },
  ja: { locale: 'ja-JP', female: 'ja-JP-NanamiNeural', male: 'ja-JP-KeitaNeural' },
  pt: { locale: 'pt-BR', female: 'pt-BR-FranciscaNeural', male: 'pt-BR-AntonioNeural' },
};

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Detects whether text is Devanagari Hindi, Romanized Hinglish, or other/English.
 */
export function detectSpeechScript(text = '') {
  const s = String(text || '');
  if (/[\u0900-\u097F]/.test(s)) return 'Hindi';
  if (detectLanguage(s) === 'Hinglish') return 'Hinglish';
  const matches = s.match(HINGLISH_WORD_RE) || [];
  if (matches.length >= 2) return 'Hinglish';
  return 'Other';
}

/**
 * Strips markdown, clarifying JSON blocks, URLs, and code fences so TTS sounds human.
 */
export function cleanTextForSpeech(rawText = '', isHindiLike = false) {
  let text = String(rawText || '');
  // Remove clarifying & follow-up suggestion JSON blocks
  text = text.replace(/<aisa_clarify>[\s\S]*?(?:<\/aisa_clarify>|$)/gi, ' ');
  text = text.replace(/<aisa_suggestions>[\s\S]*?(?:<\/aisa_suggestions>|$)/gi, ' ');
  text = text.replace(/```aisa[_-]clarify[\s\S]*?(?:```|$)/gi, ' ');
  // Replace fenced code blocks with a brief cue
  text = text.replace(/```[\s\S]*?```/g, isHindiLike ? ' कोड उदाहरण स्क्रीन पर दिया गया है। ' : ' Code snippet shown on screen. ');
  // Convert markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
  // Strip bare URLs
  text = text.replace(/https?:\/\/\S+/g, '');
  // Normalize Indian Rupee symbol
  text = text.replace(/₹\s*([\d,]+(?:\.\d+)?)/g, isHindiLike ? '$1 रुपये' : '$1 rupees');
  // Strip markdown formatting symbols
  text = text.replace(/[`*_~#>|]/g, ' ');
  text = text.replace(/^\s*[-•]\s+/gm, '');
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_TTS_CHARS);
}

/**
 * Converts Hinglish (Hindi written in English letters) to natural Devanagari Hindi
 * so Azure's hi-IN neural voice speaks it with an authentic Indian Hindi accent.
 */
async function transliterateHinglishToDevanagari(text) {
  if (!env.OPENAI_API_KEY || !text) return text;
  try {
    const { data } = await axios.post(
      'https://api.openai.com/v1/chat/completions',
      {
        model: env.OPENAI_MODEL,
        temperature: 0,
        max_tokens: 900,
        messages: [
          {
            role: 'system',
            content:
              'Convert Romanized Hindi (Hinglish) text into natural Devanagari Hindi script for an Indian Text-to-Speech voice so it sounds like a native Indian speaker. ' +
              'Keep common English technical/brand terms (like MERN, React, Next.js, API, AISA, Node.js, MongoDB) natural so they are pronounced clearly. ' +
              'Keep numbers, punctuation, and meaning identical. Output ONLY the converted text with no explanation.',
          },
          { role: 'user', content: text },
        ],
      },
      {
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        timeout: 9000,
      }
    );
    const converted = String(data?.choices?.[0]?.message?.content || '').trim();
    return converted || text;
  } catch (err) {
    console.warn('[TTS] Hinglish transliteration fallback:', err?.message || err);
    return text;
  }
}

function resolveVoiceSpec({ languageCode = 'en-IN', voiceId = '', gender = 'FEMALE', script = 'Other' }) {
  const personaKey = String(voiceId || '').trim().toLowerCase();
  const persona = VOICE_CATALOG_BY_ID.get(personaKey) || VOICE_CATALOG_BY_ID.get(DEFAULT_VOICE_ID);
  const isMale = persona ? persona.gender === 'MALE' : String(gender || '').toUpperCase() === 'MALE';
  const rawCode = String(languageCode || 'en-IN').trim();
  const baseLang = rawCode.split(/[-_]/)[0].toLowerCase();

  // If the actual text is Hindi or Hinglish, speak in authentic Hindi using the chosen persona
  if (script === 'Hindi' || script === 'Hinglish') {
    if (persona) {
      return {
        locale: persona.multilingual ? persona.locale : 'hi-IN',
        voiceName: persona.hiVoice,
        fallbackVoice: isMale ? 'hi-IN-MadhurNeural' : 'hi-IN-SwaraNeural',
        effectiveLang: script,
        personaId: persona.id,
      };
    }
    const hi = LOCALE_VOICES.hi;
    return {
      locale: hi.locale,
      voiceName: isMale ? hi.male : hi.female,
      fallbackVoice: hi.female,
      effectiveLang: script,
      personaId: DEFAULT_VOICE_ID,
    };
  }

  // English (default Indian English or Global persona)
  if (!baseLang || baseLang === 'en') {
    if (persona) {
      return {
        locale: persona.locale,
        voiceName: persona.enVoice,
        fallbackVoice: isMale ? 'en-IN-PrabhatNeural' : 'en-IN-NeerjaNeural',
        effectiveLang: 'en',
        personaId: persona.id,
      };
    }
  }

  // Other regional / international languages: multilingual personas speak 50+ languages natively
  if (persona?.multilingual) {
    return {
      locale: persona.locale,
      voiceName: persona.enVoice,
      fallbackVoice: persona.enVoice,
      effectiveLang: baseLang || 'en',
      personaId: persona.id,
    };
  }

  const entry = LOCALE_VOICES[baseLang] || LOCALE_VOICES.en;
  return {
    locale: entry.locale,
    voiceName: isMale ? entry.male : entry.female,
    fallbackVoice: entry.femaleFallback || entry.female,
    effectiveLang: baseLang || 'en',
    personaId: persona?.id || DEFAULT_VOICE_ID,
  };
}

function buildSsml({ text, locale, voiceName, rate = 1.0, pitch = 1.0 }) {
  const safeRate = Math.max(0.7, Math.min(1.4, Number(rate) || 1.0));
  const safePitch = Math.max(0.85, Math.min(1.15, Number(pitch) || 1.0));
  const ratePct = Math.round((safeRate - 1) * 100);
  const pitchPct = Math.round((safePitch - 1) * 100);
  const rateAttr = `${ratePct >= 0 ? '+' : ''}${ratePct}%`;
  const pitchAttr = `${pitchPct >= 0 ? '+' : ''}${pitchPct}%`;

  const body =
    ratePct === 0 && pitchPct === 0
      ? escapeXml(text)
      : `<prosody rate="${rateAttr}" pitch="${pitchAttr}">${escapeXml(text)}</prosody>`;

  return `<speak version="1.0" xml:lang="${locale}"><voice xml:lang="${locale}" name="${voiceName}">${body}</voice></speak>`;
}

async function callAzureTts(ssml, lowLatency = false) {
  const region = env.AZURE_SPEECH_REGION || 'centralindia';
  const url = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
  const res = await axios.post(url, ssml, {
    headers: {
      'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': lowLatency
        ? 'audio-16khz-32kbitrate-mono-mp3'
        : 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': 'AISA-Backend/1.0',
    },
    responseType: 'arraybuffer',
    timeout: 25000,
  });
  return Buffer.from(res.data);
}

/**
 * Synthesizes natural human speech (MP3 Buffer) via Azure AI Speech Neural TTS.
 * Automatically handles Hindi & Hinglish (Romanized Hindi -> Devanagari -> hi-IN-SwaraNeural).
 */
export async function synthesizeWithAzureSpeech({
  text,
  languageCode = 'en-IN',
  voiceId = '',
  gender = 'FEMALE',
  rate = 1.0,
  pitch = 1.0,
  lowLatency = false,
}) {
  if (!env.AZURE_SPEECH_KEY) {
    throw new AppError('Text-to-speech is not configured on this server (AZURE_SPEECH_KEY missing).', 503);
  }

  const script = detectSpeechScript(text);
  const isHindiLike = script === 'Hindi' || script === 'Hinglish' || String(languageCode).toLowerCase().startsWith('hi');
  const cleanText = cleanTextForSpeech(text, isHindiLike);
  if (!cleanText) {
    throw new AppError('No speakable text provided.', 400);
  }

  const voiceSpec = resolveVoiceSpec({ languageCode, voiceId, gender, script });

  const cacheKey = crypto
    .createHash('sha1')
    .update(`${cleanText}|${voiceSpec.voiceName}|${Number(rate) || 1}|${Number(pitch) || 1}`)
    .digest('hex');

  if (ttsCache.has(cacheKey)) {
    const cached = ttsCache.get(cacheKey);
    // Refresh LRU order
    ttsCache.delete(cacheKey);
    ttsCache.set(cacheKey, cached);
    return { ...cached, cached: true };
  }

  let spokenText = cleanText;
  if (script === 'Hinglish') {
    spokenText = await transliterateHinglishToDevanagari(cleanText);
  }

  let audioBuffer;
  let usedVoice = voiceSpec.voiceName;
  try {
    const ssml = buildSsml({
      text: spokenText,
      locale: voiceSpec.locale,
      voiceName: voiceSpec.voiceName,
      rate,
      pitch,
    });
    audioBuffer = await callAzureTts(ssml, lowLatency);
  } catch (err) {
    // Fallback cleanly if an expressive/regional voice rejects prosody or isn't enabled
    if (voiceSpec.fallbackVoice && voiceSpec.fallbackVoice !== voiceSpec.voiceName) {
      usedVoice = voiceSpec.fallbackVoice;
      const fallbackSsml = buildSsml({
        text: spokenText,
        locale: voiceSpec.locale,
        voiceName: usedVoice,
        rate,
        pitch: 1.0,
      });
      audioBuffer = await callAzureTts(fallbackSsml, lowLatency);
    } else {
      const status = err?.response?.status;
      const detail = err?.message || 'Azure Speech synthesis failed';
      throw new AppError('Failed to synthesize speech', status && status >= 400 && status < 600 ? status : 502, detail);
    }
  }

  const result = {
    audio: audioBuffer,
    mimeType: 'audio/mpeg',
    voice: usedVoice,
    locale: voiceSpec.locale,
    detectedScript: script,
  };

  ttsCache.set(cacheKey, result);
  if (ttsCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = ttsCache.keys().next().value;
    if (oldestKey) ttsCache.delete(oldestKey);
  }

  console.log(
    `[TTS] voice=${usedVoice} script=${script} chars=${spokenText.length} bytes=${audioBuffer.length}`
  );
  return { ...result, cached: false };
}
