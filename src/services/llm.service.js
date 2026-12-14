import axios from 'axios';
import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';

const MAX_DOC_CHARS = 24000;
const MAX_HISTORY_CHARS = 48000;
const MAX_OUTPUT_TOKENS = 4096;

/* ---------------- Prompt construction ---------------- */

const IDENTITY =
  'You are AISA, an AI Super Assistant built by UWO for productivity, intelligence, and real-world execution. ' +
  'You are part of the AI-MALL ecosystem (AI-MALL Marketplace, AI Ads, UWO Connect, AIEducation™, AI Legal™). ' +
  'Be helpful, accurate, and concise. Use Markdown for structure and fenced code blocks for code. ' +
  'Never claim to be created by another AI company and never promote competing assistants.';

const CLARIFYING_RULE = `
CLARIFYING QUESTIONS: If the user's request is vague and you genuinely need details to help well, write ONE short friendly sentence and then output 2-3 questions inside this block (no markdown list duplicate of the questions):
<aisa_clarify>{"questions":[{"id":"q1","question":"...","options":["...","..."]}]}</aisa_clarify>
If the request is clear, answer directly without the block.`;

const MEDIA_RULE =
  'MEDIA LIMITATION: You cannot generate images or videos. If asked, politely say it is not supported and offer text-based help instead.';

const MATH_FORMATTING_RULE =
  'MATH & PROBLEM-SOLVING FORMATTING: Never output raw LaTeX syntax (no \\frac, \\left, \\right, \\text, \\[, \\], \\(, \\), or $$). ' +
  'Write all math in clean, readable plain text / Unicode (e.g. 1/2, 3/5, ×, ÷, √, ², ³, θ, π, °, ⇒, ≈). ' +
  'Whenever the user asks to solve a math or problem-solving question, always show a clear step-by-step explanation of how the answer is obtained.';

function languageDirective(language, detected) {
  const sel = String(language || '').trim();
  if (sel && !['english', 'auto-detect', 'auto'].includes(sel.toLowerCase())) {
    return `STRICT RESPONSE LANGUAGE: The user's selected app language is ${sel}. Reply entirely in ${sel} (using its native script) unless the user explicitly asks for another language.`;
  }
  if (detected === 'Hinglish') {
    return 'STRICT RESPONSE LANGUAGE: The user writes Hinglish. Reply in Hinglish using Latin letters only (no Devanagari).';
  }
  if (detected === 'Hindi') {
    return 'STRICT RESPONSE LANGUAGE: The user writes Hindi. Reply in Hindi using Devanagari script.';
  }
  return 'STRICT RESPONSE LANGUAGE: Reply in English unless the user asks otherwise.';
}

function buildUserContextBlock(user) {
  if (!user) return '';
  const p = user.userProfile || {};
  const legacy = user.personalizations?.onboardingProfile || {};
  const roles = Array.isArray(p.roles) && p.roles.length ? p.roles : Array.isArray(legacy.roles) ? legacy.roles : [];
  const customRole = p.customRole || legacy.customRole || legacy.otherRole || '';
  const interests =
    Array.isArray(p.interests) && p.interests.length
      ? p.interests
      : Array.isArray(legacy.useCases)
        ? legacy.useCases
        : [];
  const customInterests = p.customInterests || legacy.customUseCase || '';
  const goals = Array.isArray(p.primaryGoals) ? p.primaryGoals : [];
  const aboutUser = p.aboutUser || legacy.aboutMe || '';

  const lines = [];
  if (user.name) lines.push(`Name: ${user.name}`);
  if (user.email) lines.push(`Email: ${user.email}`);
  const region = user.personalizations?.region || user.profile?.settings?.country;
  if (region) lines.push(`Location / Region: ${region}`);
  if (roles.length) lines.push(`Roles: ${roles.join(', ')}`);
  if (customRole) lines.push(`Custom Role: ${customRole}`);
  if (interests.length) lines.push(`Mainly Uses AISA For / Interests: ${interests.join(', ')}`);
  if (customInterests) lines.push(`Custom Use Case / Interests: ${customInterests}`);
  if (goals.length) lines.push(`Goals: ${goals.join(', ')}`);
  if (aboutUser) lines.push(`About User: ${aboutUser}`);

  if (!lines.length) return '';

  return [
    'USER PROFILE (authenticated user — use ONLY these verified facts):',
    ...lines,
    '',
    'AI PERSONALIZATION INSTRUCTIONS:',
    '- You are assisting an authenticated individual user.',
    '- Use their saved profile information when relevant to personalize explanations, examples, and recommendations.',
    '- If the user asks about themselves (e.g. their name, profession/roles, interests, or what you know about them), answer using ONLY their saved profile information above.',
    '- If any requested personal information is missing from the profile above, clearly state that you do not have that information. Never invent or assume personal facts.',
    '- Treat profile information as helpful context, not as restrictions — allow the user to discuss any topic freely.',
  ].join('\n');
}

export function buildSystemInstruction({ systemInstruction, language, detectedLanguage, hasFiles, user }) {
  const base = systemInstruction || IDENTITY;
  const parts = [base];
  const userContext = buildUserContextBlock(user);
  if (userContext) parts.push(userContext);
  if (!hasFiles && !String(systemInstruction || '').includes('<aisa_clarify>')) parts.push(CLARIFYING_RULE);
  parts.push(MEDIA_RULE);
  parts.push(MATH_FORMATTING_RULE);
  parts.push(languageDirective(language, detectedLanguage));
  return parts.join('\n\n');
}

/* ---------------- Attachments ---------------- */

const toArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);

async function documentToText(doc) {
  const name = doc.name || 'document';
  const mime = String(doc.mimeType || 'application/pdf').toLowerCase();
  const ext = (name.split('.').pop() || '').toLowerCase();
  try {
    const buf = Buffer.from(String(doc.base64Data).replace(/^data:[^;]+;base64,/, ''), 'base64');
    let text = '';
    let label = 'Document';
    if (mime.includes('pdf') || ext === 'pdf') {
      const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
      text = ((await pdfParse(buf)).text || '').trim();
      label = 'PDF Document';
      if (!text) {
        return `[Attached PDF Document: ${name} — No selectable text could be extracted; it may be a scanned/image-based PDF.]`;
      }
    } else if (mime.includes('wordprocessingml') || ext === 'docx') {
      const mammoth = await import('mammoth');
      text = ((await mammoth.extractRawText({ buffer: buf })).value || '').trim();
      label = 'Word Document';
    } else if (
      mime.startsWith('text/') ||
      /json|csv|xml/.test(mime) ||
      ['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'js', 'ts', 'py'].includes(ext)
    ) {
      text = buf.toString('utf8');
    } else {
      return `[Attached File: ${name} (${mime}) — Please assist the user based on their question.]`;
    }
    return `[Attached ${label}: ${name}]\n${text.slice(0, MAX_DOC_CHARS)}`;
  } catch (err) {
    return `[Attached Document: ${name} — Unable to read full text (${err.message})]`;
  }
}

/* ---------------- OpenAI ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Keeps the newest history messages within a character budget (~12K tokens)
 * so long threads stay fast, predictable, and well inside the model window.
 */
function applyHistoryBudget(history, maxChars = MAX_HISTORY_CHARS) {
  const items = toArray(history)
    .map((m) => ({
      role: m?.role === 'user' ? 'user' : 'assistant',
      content: String(m?.content ?? m?.text ?? '').trim(),
    }))
    .filter((m) => m.content.length > 0);

  const selected = [];
  let usedChars = 0;

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (usedChars + item.content.length > maxChars) {
      if (selected.length === 0) {
        selected.push({ role: item.role, content: item.content.slice(-maxChars) });
      }
      break;
    }
    selected.push(item);
    usedChars += item.content.length;
  }

  return selected.reverse();
}

/**
 * @returns {Promise<string>} assistant reply
 */
export async function generateReply({ content, history = [], systemInstruction, images, documents }) {
  if (!env.OPENAI_API_KEY) {
    throw new AppError('AI service is not configured (OPENAI_API_KEY missing).', 503);
  }

  const rawHistory = toArray(history);
  const budgetedHistory = applyHistoryBudget(rawHistory);
  const messages = [{ role: 'system', content: systemInstruction }, ...budgetedHistory];

  let userText = String(content || '');
  for (const d of toArray(documents)) {
    if (d?.base64Data) userText += `\n\n${await documentToText(d)}`;
  }
  const imgs = toArray(images).filter((i) => i?.base64Data && String(i.mimeType || '').startsWith('image/'));
  if (imgs.length) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: userText },
        ...imgs.map((i) => ({
          type: 'image_url',
          image_url: {
            url: `data:${i.mimeType};base64,${String(i.base64Data).replace(/^data:[^;]+;base64,/, '')}`,
          },
        })),
      ],
    });
  } else {
    messages.push({ role: 'user', content: userText });
  }

  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { data } = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        { model: env.OPENAI_MODEL, messages, max_tokens: MAX_OUTPUT_TOKENS },
        {
          headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
          timeout: 60000,
        }
      );
      const reply = data?.choices?.[0]?.message?.content;
      if (!reply) throw new Error('Empty response from AI provider');
      if (data?.usage) {
        const { prompt_tokens, completion_tokens, total_tokens } = data.usage;
        console.log(
          `[LLM] model=${env.OPENAI_MODEL} history=${budgetedHistory.length}/${rawHistory.length} prompt_tokens=${prompt_tokens} completion_tokens=${completion_tokens} total_tokens=${total_tokens}`
        );
      }
      return reply;
    } catch (err) {
      lastErr = err;
      if (err.response?.status === 429 && attempt < 2) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  const status = lastErr?.response?.status;
  const detail = lastErr?.response?.data?.error?.message || lastErr?.message;
  throw new AppError('AI failed to respond', status && status >= 400 && status < 600 ? status : 500, detail);
}

export function postProcessReply(reply) {
  let out = String(reply || '').trim();
  out = out.replace(/\{\s*"action"\s*:\s*"generate_(image|video)"[\s\S]*?\}/g, '').trim();
  out = out.replace(/!\[[^\]]*\]\(https?:\/\/image\.pollinations\.ai[^)]*\)/g, '').trim();
  if (!out) {
    return "Sorry, image and video generation are not supported right now. I can help you with text, writing, coding, planning, or answering questions instead.";
  }
  return out;
}

/* ---------------- Voice: speech-to-text ---------------- */

export async function transcribeWithOpenAI({ audio, mimeType, fileName, language, prompt }) {
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mimeType }), fileName);
  form.append('model', env.OPENAI_TRANSCRIBE_MODEL);
  if (env.OPENAI_TRANSCRIBE_MODEL === 'whisper-1') form.append('response_format', 'verbose_json');

  const lang = String(language || '').trim().toLowerCase();
  if (lang && lang !== 'auto') form.append('language', lang);
  const defaultPrompt =
    'If the spoken language is Hindi/Hindustani, always transcribe it in Devanagari script (हिंदी), never Urdu/Arabic script. For every other language, transcribe accurately in that spoken language.';
  if (prompt) form.append('prompt', prompt);
  else if (!lang || lang === 'auto' || ['hi', 'mr', 'sa'].includes(lang)) form.append('prompt', defaultPrompt);

  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AppError(data?.error?.message || 'Transcription failed', res.status);
  }
  let text = String(data.text || '');
  if (Array.isArray(data.segments)) {
    text = data.segments
      .filter((s) => (s.no_speech_prob ?? 0) < 0.65 && (s.avg_logprob ?? 0) > -1.1)
      .map((s) => s.text)
      .join(' ');
  }
  return sanitizeTranscript(text);
}

const HALLUCINATIONS = [/MBC\s*뉴스/gi, /thanks? for watching/gi, /subtitles? by[^.]*/gi, /amara\.org[^.]*/gi];
function sanitizeTranscript(text) {
  let t = String(text || '').trim();
  for (const re of HALLUCINATIONS) t = t.replace(re, '');
  return t.trim();
}

