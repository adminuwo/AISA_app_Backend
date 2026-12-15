import crypto from 'crypto';
import { Router } from 'express';
import ChatSession from '../models/ChatSession.js';
import GuestUsage from '../models/GuestUsage.js';
import User from '../models/User.js';
import { env } from '../config/env.js';
import { optionalVerifyToken, verifyToken } from '../middleware/auth.js';
import {
  buildSystemInstruction,
  extractAndSaveMemories,
  findRelevantPastChatsContext,
  generateReply,
  postProcessReply,
  refreshSessionSummary,
  selectRelevantDocumentContext,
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

function getVoiceIdentity(req) {
  const fp = String(req.headers['x-device-fingerprint'] || '').trim();
  const guestId = fp ? `guest_${fp}` : null;
  return { userId: req.user?.id || null, guestId };
}

async function resolveVoiceSessionContext(req, sessionId, clientHistory) {
  const fallback = Array.isArray(clientHistory) ? clientHistory : [];
  if (!sessionId) return { history: fallback, summary: '', sessionDocuments: [] };

  const session = await ChatSession.findOne({ sessionId }).select(
    'userId guestId messages summary summarizedCount sessionDocuments'
  );
  if (!session) return { history: fallback, summary: '', sessionDocuments: [] };

  const { userId, guestId } = getVoiceIdentity(req);
  const allowed = userId
    ? (!session.userId || String(session.userId) === userId)
    : (guestId && !session.userId && session.guestId === guestId);
  if (!allowed) return { history: fallback, summary: '', sessionDocuments: [] };

  const sessionDocuments = Array.isArray(session.sessionDocuments) ? session.sessionDocuments : [];
  const dbMsgs = Array.isArray(session.messages) ? session.messages : [];
  if (dbMsgs.length === 0) {
    return { history: fallback, summary: session.summary || '', sessionDocuments };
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

    // The app sends data-URI mime like "audio/wav"; prefer the declared one.
    if (isSilentWav(audio)) return res.json({ text: '' });

    const text = await transcribeWithOpenAI({ audio, mimeType, fileName, language, prompt });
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

/* POST /api/voice/synthesize  { text, languageCode?, voiceId?, gender?, rate?, pitch?, format? } -> audio/mpeg (or JSON) */
router.post('/synthesize', optionalVerifyToken, async (req, res, next) => {
  try {
    const b = req.body || {};
    const text = String(b.text || '').trim();
    if (!text) {
      return res.status(400).json({ error: 'text is required', message: 'text is required' });
    }

    const effectiveVoiceId =
      String(b.voiceId || req.user?.personalizations?.voiceId || DEFAULT_VOICE_ID).trim();

    const result = await synthesizeWithAzureSpeech({
      text,
      languageCode: b.languageCode || b.language || 'en-IN',
      voiceId: effectiveVoiceId,
      gender: b.gender || 'FEMALE',
      rate: b.rate ?? 1.0,
      pitch: b.pitch ?? 1.0,
    });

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
router.post('/converse', optionalVerifyToken, async (req, res, next) => {
  try {
    const b = req.body || {};
    let transcript = String(b.text || '').trim();

    if (!transcript && b.audioBase64) {
      if (!env.OPENAI_API_KEY) {
        return res.status(503).json({
          error: 'Voice transcription is not configured (OPENAI_API_KEY missing).',
          message: 'Voice transcription is not configured (OPENAI_API_KEY missing).',
        });
      }
      const b64 = String(b.audioBase64 || '').replace(/^data:[^;]+;base64,/, '');
      const audio = Buffer.from(b64, 'base64');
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

    // Enforce guest & free-plan limits identically to POST /api/chat
    const guestFp = String(req.headers['x-device-fingerprint'] || req.ip || 'anon').trim();
    if (!req.user) {
      const g = await GuestUsage.findOne({ fingerprint: guestFp }).lean();
      if ((g?.chatCount || 0) >= 4) {
        return res.status(403).json({
          error: 'GUEST_CHAT_LIMIT_REACHED',
          message: 'You have used your 4 free guest chats. Please log in or create an account to continue.',
        });
      }
    } else if (!req.user.plan || req.user.plan === 'free') {
      const chatCount = req.user.usage?.chatCount || 0;
      if (chatCount >= 15) {
        return res.status(403).json({
          error: 'FREE_CHAT_LIMIT_REACHED',
          message: 'You have reached your 15 free chat limit. Please upgrade your plan to continue.',
        });
      }
    }

    const sessionId =
      String(b.sessionId || '').trim() || `sess_${crypto.randomBytes(8).toString('hex')}`;
    const detectedLanguage = detectLanguage(transcript);
    const includeAgents = /\b(agent|agents|marketplace|tool|tools|ai mall|aimall)\b/i.test(transcript);

    // Run session context + past-chat recall in parallel to minimize latency
    const [sessionCtx, pastChatsContext] = await Promise.all([
      resolveVoiceSessionContext(req, sessionId, b.history),
      req.user ? findRelevantPastChatsContext(req.user, sessionId, transcript) : Promise.resolve(''),
    ]);
    const {
      history: resolvedHistory,
      summary: sessionSummary,
      sessionDocuments,
    } = sessionCtx;

    const documentContext = selectRelevantDocumentContext(sessionDocuments, transcript);

    const systemInstruction = await buildSystemInstruction({
      systemInstruction: VOICE_CONVERSATION_PROMPT,
      language: b.language,
      detectedLanguage,
      hasFiles: Boolean(documentContext),
      isVoiceMode: true,
      includeAgents,
      user: req.user,
      sessionSummary,
      documentContext,
      pastChatsContext,
    });

    const rawReply = await generateReply({
      content: transcript,
      history: resolvedHistory,
      systemInstruction,
      maxTokens: 200,
    });
    const reply = postProcessReply(rawReply)
      .replace(/<aisa_clarify>[\s\S]*?(?:<\/aisa_clarify>|$)/gi, '')
      .replace(/<aisa_suggestions>[\s\S]*?(?:<\/aisa_suggestions>|$)/gi, '')
      .trim();

    const effectiveVoiceId = String(
      b.voiceId || req.user?.personalizations?.voiceId || DEFAULT_VOICE_ID
    ).trim();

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
        if (!reqUser) {
          await GuestUsage.updateOne(
            { fingerprint: guestFp },
            { $inc: { chatCount: 1 } },
            { upsert: true }
          );
        } else if (!reqUser.plan || reqUser.plan === 'free') {
          await User.updateOne({ _id: reqUser.id }, { $inc: { 'usage.chatCount': 1 } });
        }

        if (shouldSaveHistory && (userId || guestId)) {
          const existing = await ChatSession.findOne({ sessionId }).select('title userId guestId');
          const $set = { lastModified: now };
          if (!existing || !existing.title || existing.title === 'New Chat') {
            $set.title = transcript.slice(0, 42) || 'Voice Chat';
          }
          if (userId) $set.userId = userId;
          else $set.guestId = guestId;

          const session = await ChatSession.findOneAndUpdate(
            { sessionId },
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
            { new: true, upsert: true, runValidators: true }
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

