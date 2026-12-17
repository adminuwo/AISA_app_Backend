import crypto from 'crypto';
import { Router } from 'express';
import ChatSession from '../models/ChatSession.js';
import User from '../models/User.js';
import { env } from '../config/env.js';
import { optionalVerifyToken, verifyToken } from '../middleware/auth.js';
import {
  checkChatAndMediaQuota,
  checkVoiceQuota,
  estimateTtsSeconds,
  getClientIp,
  recordVoiceUsage,
} from '../services/usage.service.js';
import { fetchRealtimeContext, isLikelyRealtimeFollowUp } from '../services/realtime.service.js';
import {
  buildSystemInstruction,
  extractAndSaveMemories,
  findRelevantPastChatsContext,
  generateReply,
  hydrateSessionImagesForVision,
  postProcessReply,
  refreshSessionSummary,
  selectRelevantDocumentContext,
  selectRelevantSessionImages,
  transcribeWithOpenAI,
} from '../services/llm.service.js';
import {
  AISA_VOICE_CATALOG,
  DEFAULT_VOICE_ID,
  synthesizeWithAzureSpeech,
} from '../services/tts.service.js';
import { detectLanguage } from '../utils/helpers.js';

const router = Router();

const VOICE_CONVERSATION_PROMPT =
  'You are AISA, an AI Super Assistant built by UWO (AI-MALL ecosystem). ' +
  'LIVE VOICE CONVERSATION MODE: You are speaking aloud in a fast real-time voice conversation. ' +
  'Keep replies super crisp, warm, and natural: strictly 1-2 short spoken sentences (under 35 words) unless the user explicitly asks for a detailed explanation. ' +
  'Never output markdown formatting (no **, #, bullet lists, tables, code fences, or URLs) and NEVER output <aisa_clarify> blocks.';

const MAX_TTS_TEXT_CHARS = 4000;
const MAX_VOICE_TRANSCRIPT_CHARS = 4000;
const PIN_UNLOCK_GRACE_MS = 15 * 60 * 1000;

async function isVoiceSessionUnlockedForUser(req, session) {
  if (!session?.isLocked) return true;
  if (!req.user?.id) return false;
  const u = await User.findById(req.user.id).select('+chatLockPinHash +chatLockPinVerifiedAt').lean();
  if (!u?.chatLockPinHash) return true;
  const verifiedAt = u.chatLockPinVerifiedAt ? new Date(u.chatLockPinVerifiedAt).getTime() : 0;
  return verifiedAt > 0 && Date.now() - verifiedAt <= PIN_UNLOCK_GRACE_MS;
}

function isVoiceSessionOwnedByCaller(session, { userId, guestId }) {
  if (!session) return true;
  if (userId) {
    if (session.userId) return String(session.userId) === String(userId);
    return Boolean(!session.guestId || session.guestId === guestId);
  }
  return Boolean(guestId && !session.userId && session.guestId === guestId);
}

function getVoiceIdentity(req) {
  const fp = String(req.headers['x-device-fingerprint'] || '').trim();
  const guestId = fp ? `guest_${fp}` : null;
  return { userId: req.user?.id || null, guestId };
}

async function resolveVoiceSessionContext(req, sessionId, clientHistory) {
  const fallback = Array.isArray(clientHistory) ? clientHistory : [];
  if (!sessionId) return { history: fallback, summary: '', sessionDocuments: [], sessionImages: [] };

  const session = await ChatSession.findOne({ sessionId }).select(
    'userId guestId isLocked messages summary summarizedCount sessionDocuments sessionImages'
  );
  if (!session) return { history: fallback, summary: '', sessionDocuments: [], sessionImages: [] };

  const caller = getVoiceIdentity(req);
  if (!isVoiceSessionOwnedByCaller(session, caller) || !(await isVoiceSessionUnlockedForUser(req, session))) {
    return { history: fallback, summary: '', sessionDocuments: [], sessionImages: [] };
  }

  const sessionDocuments = Array.isArray(session.sessionDocuments) ? session.sessionDocuments : [];
  const sessionImages = Array.isArray(session.sessionImages) ? session.sessionImages : [];
  const dbMsgs = Array.isArray(session.messages) ? session.messages : [];
  if (dbMsgs.length === 0) {
    return { history: fallback, summary: session.summary || '', sessionDocuments, sessionImages };
  }

  const startIdx = Math.max(0, Math.min(Number(session.summarizedCount) || 0, dbMsgs.length));
  const recentDbHistory = dbMsgs.slice(startIdx).map((m) => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    content: m.content,
  }));

  return {
    history: recentDbHistory.length > 0 ? recentDbHistory : fallback,
    summary: session.summary || '',
    sessionDocuments,
    sessionImages,
  };
}

/** Returns true when a 16-bit PCM WAV is essentially silent (saves an API call). */
function isSilentWav(buf) {
  try {
    if (buf.length < 64 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return false;
    const dataIdx = buf.indexOf('data', 12, 'ascii');
    if (dataIdx < 0) return false;
    const start = dataIdx + 8;
    let peak = 0;
    let sumSq = 0;
    let n = 0;
    for (let i = start; i + 1 < buf.length; i += 2) {
      const s = buf.readInt16LE(i);
      peak = Math.max(peak, Math.abs(s));
      sumSq += s * s;
      n++;
    }
    return n > 0 && peak < 450 && Math.sqrt(sumSq / n) < 120;
  } catch {
    return false;
  }
}

/* POST /api/voice/transcribe  { audioBase64, mimeType, fileName, language } -> { text } */
router.post('/transcribe', verifyToken, async (req, res, next) => {
  try {
    if (!env.OPENAI_API_KEY) {
      return res.status(503).json({
        error: 'Voice transcription is not configured (OPENAI_API_KEY missing).',
        message: 'Voice transcription is not configured (OPENAI_API_KEY missing).',
      });
    }
    const { audioBase64, mimeType = 'audio/m4a', fileName = 'recording.m4a', language, prompt } = req.body || {};
    const b64 = String(audioBase64 || '').replace(/^data:[^;]+;base64,/, '');
    const audio = Buffer.from(b64, 'base64');
    if (!audio.length) return res.status(400).json({ error: 'Audio file is required.', message: 'Audio file is required.' });
    if (audio.length > 3 * 1024 * 1024) {
      return res.status(413).json({ error: 'Audio clip is too long (max 3 MB).', message: 'Audio clip is too long (max 3 MB).' });
    }

    // The app sends data-URI mime like "audio/wav"; prefer the declared one.
    if (isSilentWav(audio)) return res.json({ text: '' });

    // Estimate audio duration (~16KB/sec for WAV, ~6KB/sec for m4a/webm) and check Voice Pool quota
    const bytesPerSec = String(mimeType).includes('wav') ? 32000 : 6000;
    const estSeconds = Math.max(3, Math.min(180, Math.ceil(audio.length / bytesPerSec)));
    const voiceQuota = await checkVoiceQuota(req, { estimatedSeconds: estSeconds });
    if (!voiceQuota.ok) {
      return res.status(voiceQuota.status).json({ code: voiceQuota.code, error: voiceQuota.code, message: voiceQuota.message });
    }

    const text = await transcribeWithOpenAI({ audio, mimeType, fileName, language, prompt });
    if (text && text.trim()) {
      void recordVoiceUsage(req, { secondsUsed: estSeconds }).catch(() => {});
    }
    res.json({ text });
  } catch (e) {
    if (e.statusCode) return res.status(e.statusCode).json({ error: e.message, message: e.message });
    next(e);
  }
});

/* GET /api/voice/voices -> curated neural voice catalog */
router.get('/voices', optionalVerifyToken, (_req, res) => {
  res.json({
    defaultVoiceId: DEFAULT_VOICE_ID,
    voices: AISA_VOICE_CATALOG.map(({ id, name, gender, accent, tagline }) => ({
      id,
      name,
      gender,
      accent,
      tagline,
    })),
  });
});

/* POST /api/voice/synthesize  { text, languageCode?, voiceId?, gender?, rate?, pitch?, preview?, format? } -> audio/mpeg (or JSON) */
router.post('/synthesize', verifyToken, async (req, res, next) => {
  try {
    const b = req.body || {};
    const text = String(b.text || '').trim();
    if (!text) {
      return res.status(400).json({ error: 'text is required', message: 'text is required' });
    }
    if (text.length > MAX_TTS_TEXT_CHARS) {
      return res.status(413).json({
        error: `Text is too long for speech synthesis (max ${MAX_TTS_TEXT_CHARS} characters).`,
        message: `Text is too long for speech synthesis (max ${MAX_TTS_TEXT_CHARS} characters).`,
      });
    }

    const isPreview = Boolean(b.preview) && text.length <= 140;
    const requestedVoiceId = String(
      b.voiceId || req.user?.personalizations?.voiceId || DEFAULT_VOICE_ID
    ).trim();
    const estSeconds = estimateTtsSeconds(text);

    const voiceQuota = await checkVoiceQuota(req, {
      estimatedSeconds: estSeconds,
      voiceId: requestedVoiceId,
      isPreview,
    });
    if (!voiceQuota.ok) {
      return res.status(voiceQuota.status).json({ code: voiceQuota.code, error: voiceQuota.code, message: voiceQuota.message });
    }

    const effectiveVoiceId = isPreview
      ? requestedVoiceId
      : voiceQuota.effectiveVoiceId || requestedVoiceId;

    const result = await synthesizeWithAzureSpeech({
      text,
      languageCode: b.languageCode || b.language || 'en-IN',
      voiceId: effectiveVoiceId,
      gender: b.gender || 'FEMALE',
      rate: b.rate ?? 1.0,
      pitch: b.pitch ?? 1.0,
    });

    if (!isPreview && !result.cached) {
      void recordVoiceUsage(req, { secondsUsed: estSeconds }).catch(() => {});
    }

    res.setHeader('X-TTS-Voice', result.voice);
    res.setHeader('X-TTS-Script', result.detectedScript);
    res.setHeader('X-TTS-Cached', result.cached ? '1' : '0');

    if (b.format === 'json') {
      return res.json({
        audioBase64: result.audio.toString('base64'),
        mimeType: result.mimeType,
        voice: result.voice,
        locale: result.locale,
        detectedScript: result.detectedScript,
      });
    }

    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(result.audio);
  } catch (e) {
    if (e.statusCode) {
      return res.status(e.statusCode).json({ error: e.message, message: e.message });
    }
    next(e);
  }
});

/*
 * POST /api/voice/converse
 * Single-roundtrip Speech-to-Speech turn for Mobile Live Voice Mode:
 * accepts { text? OR audioBase64?, sessionId?, history?, language?, languageCode?, voiceId?, rate?, pitch? }
 * -> runs Phases 1-5 context + voice-concise GPT reply + Azure Neural TTS MP3 + persists session & memories.
 */
router.post('/converse', verifyToken, async (req, res, next) => {
  try {
    const b = req.body || {};
    let transcript = String(b.text || '').trim();
    const hasAudio = !transcript && Boolean(b.audioBase64);

    if (!transcript && !hasAudio) {
      return res.json({ empty: true, transcript: '', reply: '' });
    }
    if (transcript.length > MAX_VOICE_TRANSCRIPT_CHARS) {
      return res.status(413).json({
        error: `Voice message is too long (max ${MAX_VOICE_TRANSCRIPT_CHARS} characters).`,
        message: `Voice message is too long (max ${MAX_VOICE_TRANSCRIPT_CHARS} characters).`,
      });
    }

    // Enforce both daily chat FUP + monthly Voice Pool quotas BEFORE any paid Whisper/LLM/TTS calls
    const chatQuota = await checkChatAndMediaQuota(req, { imageCount: 0, docCount: 0 });
    if (!chatQuota.ok) {
      return res.status(chatQuota.status).json({ code: chatQuota.code, error: chatQuota.code, message: chatQuota.message });
    }
    const requestedVoiceId = String(
      b.voiceId || req.user?.personalizations?.voiceId || DEFAULT_VOICE_ID
    ).trim();
    const voiceQuota = await checkVoiceQuota(req, {
      estimatedSeconds: 10,
      voiceId: requestedVoiceId,
    });
    if (!voiceQuota.ok) {
      return res.status(voiceQuota.status).json({ code: voiceQuota.code, error: voiceQuota.code, message: voiceQuota.message });
    }

    if (hasAudio) {
      if (!env.OPENAI_API_KEY) {
        return res.status(503).json({
          error: 'Voice transcription is not configured (OPENAI_API_KEY missing).',
          message: 'Voice transcription is not configured (OPENAI_API_KEY missing).',
        });
      }
      const b64 = String(b.audioBase64 || '').replace(/^data:[^;]+;base64,/, '');
      const audio = Buffer.from(b64, 'base64');
      if (audio.length > 3 * 1024 * 1024) {
        return res.status(413).json({
          error: 'Audio clip is too long (max 3 MB).',
          message: 'Audio clip is too long (max 3 MB).',
        });
      }
      if (!audio.length || isSilentWav(audio)) {
        return res.json({ empty: true, transcript: '', reply: '' });
      }
      transcript = String(
        await transcribeWithOpenAI({
          audio,
          mimeType: b.mimeType || 'audio/m4a',
          fileName: b.fileName || 'live_voice.m4a',
          language: b.whisperLanguage || undefined,
        })
      ).trim();
    }

    if (!transcript) {
      return res.json({ empty: true, transcript: '', reply: '' });
    }

    const sessionId =
      String(b.sessionId || '').trim() || `sess_${crypto.randomBytes(8).toString('hex')}`;
    const detectedLanguage = detectLanguage(transcript);
    const includeAgents = /\b(agent|agents|marketplace|tool|tools|ai mall|aimall)\b/i.test(transcript);

    // Run session context + past-chat recall + real-time lookup in parallel to minimize latency
    const clientHistory = Array.isArray(b.history) ? b.history : [];
    let [sessionCtx, pastChatsContext, realtimeResult] = await Promise.all([
      resolveVoiceSessionContext(req, sessionId, clientHistory),
      req.user && chatQuota.eff?.pastChatsEnabled
        ? findRelevantPastChatsContext(req.user, sessionId, transcript)
        : Promise.resolve(''),
      fetchRealtimeContext({
        message: transcript,
        history: clientHistory,
        user: req.user,
        planId: chatQuota.planId,
        ip: getClientIp(req),
        forVoice: true,
        timeoutMs: 2500,
      }),
    ]);
    const {
      history: resolvedHistory,
      summary: sessionSummary,
      sessionDocuments,
      sessionImages,
    } = sessionCtx;

    if (
      !realtimeResult.used &&
      resolvedHistory.length > 0 &&
      clientHistory.length === 0 &&
      isLikelyRealtimeFollowUp(transcript)
    ) {
      realtimeResult = await fetchRealtimeContext({
        message: transcript,
        history: resolvedHistory,
        user: req.user,
        planId: chatQuota.planId,
        ip: getClientIp(req),
        forVoice: true,
        timeoutMs: 2500,
      });
    }

    const documentContext = selectRelevantDocumentContext(sessionDocuments, transcript);
    let hydratedSessionImages = [];
    if (sessionImages.length > 0) {
      const selectedImgs = selectRelevantSessionImages(sessionImages, transcript, {
        recentHistoryLength: resolvedHistory.length,
        maxImages: 1,
      });
      if (selectedImgs.length > 0) {
        hydratedSessionImages = await hydrateSessionImagesForVision(selectedImgs);
      }
    }

    const systemInstruction = await buildSystemInstruction({
      systemInstruction: VOICE_CONVERSATION_PROMPT,
      language: b.language,
      detectedLanguage,
      hasFiles: Boolean(documentContext) || hydratedSessionImages.length > 0,
      isVoiceMode: true,
      includeAgents,
      user: req.user,
      sessionSummary,
      documentContext,
      sessionImagesMeta: hydratedSessionImages,
      pastChatsContext,
      realtimeContext: realtimeResult.contextBlock,
    });

    const rawReply = await generateReply({
      content: transcript,
      history: resolvedHistory,
      images: hydratedSessionImages,
      systemInstruction,
      maxTokens: 200,
    });
    const reply = postProcessReply(rawReply)
      .replace(/<aisa_clarify>[\s\S]*?(?:<\/aisa_clarify>|$)/gi, '')
      .replace(/<aisa_suggestions>[\s\S]*?(?:<\/aisa_suggestions>|$)/gi, '')
      .trim();

    const effectiveVoiceId = voiceQuota.effectiveVoiceId || requestedVoiceId;

    let audioBase64 = '';
    let mimeType = 'audio/mpeg';
    let usedVoice = '';
    let detectedScript = 'Other';
    try {
      const tts = await synthesizeWithAzureSpeech({
        text: reply,
        languageCode: b.languageCode || 'en-IN',
        voiceId: effectiveVoiceId,
        rate: b.rate ?? 1.0,
        pitch: b.pitch ?? 1.0,
        lowLatency: true,
      });
      audioBase64 = tts.audio.toString('base64');
      mimeType = tts.mimeType;
      usedVoice = tts.voice;
      detectedScript = tts.detectedScript;
    } catch (ttsErr) {
      console.warn('[voice.converse] Azure TTS failed, returning text-only fallback:', ttsErr?.message || ttsErr);
    }

    const now = Date.now();
    const userMessageId = `user_${now}`;
    const messageId = `ai_${now + 1}`;
    const spokenSeconds = estimateTtsSeconds(reply);

    // Send audio response immediately — persist usage, chat history, summary & memories asynchronously
    res.json({
      sessionId,
      transcript,
      reply,
      userMessageId,
      messageId,
      audioBase64,
      mimeType,
      voice: usedVoice,
      voiceId: effectiveVoiceId,
      detectedScript,
      language: detectedLanguage,
    });

    const shouldSaveHistory = req.user?.personalizations?.saveHistory !== false;
    const { userId, guestId } = getVoiceIdentity(req);
    const reqUser = req.user;

    void (async () => {
      try {
        await recordVoiceUsage(req, { secondsUsed: spokenSeconds, countAsChat: true });

        if (shouldSaveHistory && (userId || guestId)) {
          const existing = await ChatSession.findOne({ sessionId }).select('title userId guestId isLocked');
          // SECURITY: Never overwrite or append to another user's or locked ChatSession (prevents session hijacking)
          const caller = { userId, guestId };
          if (
            existing &&
            (!isVoiceSessionOwnedByCaller(existing, caller) ||
              !(await isVoiceSessionUnlockedForUser(req, existing)))
          ) {
            return;
          }

          const $set = { lastModified: now };
          if (!existing || !existing.title || existing.title === 'New Chat') {
            $set.title = transcript.slice(0, 42) || 'Voice Chat';
          }
          if (userId) $set.userId = userId;
          else $set.guestId = guestId;

          const ownerGuard = existing
            ? { _id: existing._id }
            : userId
              ? { sessionId, $or: [{ userId }, { userId: null }] }
              : { sessionId, userId: null, $or: [{ guestId }, { guestId: null }] };

          const session = await ChatSession.findOneAndUpdate(
            ownerGuard,
            {
              $push: {
                messages: {
                  $each: [
                    { id: userMessageId, role: 'user', content: transcript, timestamp: now },
                    { id: messageId, role: 'model', content: reply, timestamp: now + 1 },
                  ],
                },
              },
              $set,
            },
            { new: true, upsert: !existing, runValidators: true }
          );
          if (userId && session?._id) {
            await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: session._id } });
          }
          void refreshSessionSummary(sessionId);
        }

        if (reqUser?.id && reqUser.personalizations?.memoryEnabled !== false) {
          void extractAndSaveMemories(reqUser.id, transcript);
        }
      } catch (bgErr) {
        console.warn('[voice.converse] background persistence warning:', bgErr?.message || bgErr);
      }
    })();
  } catch (e) {
    if (e.statusCode) {
      return res.status(e.statusCode).json({ error: e.message, message: e.message });
    }
    next(e);
  }
});

export default router;

