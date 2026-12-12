import { Router } from 'express';
import { env } from '../config/env.js';
import { verifyToken } from '../middleware/auth.js';
import { transcribeWithOpenAI } from '../services/llm.service.js';

const router = Router();
router.use(verifyToken);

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
router.post('/transcribe', async (req, res, next) => {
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

/* POST /api/voice/synthesize — text-to-speech is intentionally not enabled yet. */
router.post('/synthesize', (_req, res) => {
  res.status(501).json({
    error: 'Text-to-speech is not enabled on this server yet.',
    message: 'Text-to-speech is not enabled on this server yet.',
  });
});

export default router;

