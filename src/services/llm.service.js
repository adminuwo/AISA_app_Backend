import crypto from 'crypto';
import axios from 'axios';
import Agent from '../models/Agent.js';
import { env } from '../config/env.js';
import ChatSession from '../models/ChatSession.js';
import User from '../models/User.js';
import { getPlanConfig } from '../config/plans.js';
import { resolveEffectivePlanId } from './usage.service.js';
import { getLiveDateTimeBlock } from './realtime.service.js';
import { downloadBlobAsBuffer, getSignedBlobUrl } from './azureBlob.service.js';
import { AppError } from '../utils/AppError.js';

const MAX_DOC_CHARS = 36000;
const MAX_STORED_DOC_CHARS = 80000;
const MAX_HISTORY_CHARS = 48000;
const MAX_OUTPUT_TOKENS = 4096;
const KEEP_RECENT_VERBATIM = 16;
const SUMMARY_BATCH_THRESHOLD = 6;
const MAX_SUMMARY_INPUT_CHARS = 24000;
const MAX_USER_MEMORIES = 50;
const MAX_MEMORY_CHARS = 300;
const MAX_MEMORY_PROMPT_CHARS = 4000;
const MAX_PAST_CHATS_SCAN = 50;
const MAX_PAST_CHATS_RESULTS = 4;
const MAX_PAST_CHATS_CHARS = 4500;
const summarizingSessions = new Set();
const extractingMemoryUsers = new Set();

const PAST_CHAT_STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was',
  'one', 'our', 'out', 'has', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see',
  'two', 'way', 'who', 'did', 'get', 'let', 'put', 'say', 'she', 'too', 'use', 'what',
  'when', 'where', 'which', 'with', 'this', 'that', 'from', 'have', 'been', 'will',
  'your', 'about', 'into', 'more', 'some', 'than', 'them', 'then', 'they', 'were',
  'would', 'could', 'should', 'there', 'their', 'before', 'after', 'please', 'tell',
  'give', 'know', 'earlier', 'previous', 'chat', 'chats', 'message', 'messages',
  'history', 'does', 'dont', 'didnt', 'just', 'like', 'also', 'very', 'much', 'want',
]);

const PAST_CHAT_OVERVIEW_RE =
  /\b(previous chats?|past chats?|other chats?|last chat|earlier chat|chat history|what did we (talk|discuss)|remember from (earlier|before|last))\b/i;

const MEMORY_TRIGGER_RE =
  /\b(remember|don'?t forget|do not forget|save this|save\s*k[ae]?r(?:\s*ke)?\s*rakh\w*|save\s*kar\w*|save\s*rakh\w*|keep in mind|note that|forget|my name is|call me|i am\b|i'm\b|i work\b|i live\b|i study\b|i know\b|i use\b|i build\b|i want to build|i code in|i develop\b|i specialize|experienced in|familiar with|my skills?|my app|my website|my platform|my job|my role|my company|my startup|my business|my project|my secret|my code|my budget|my goal|my stack|my tech|my language|i prefer|i always|always reply|always use|never use|my team|my deadline|yaad rakh\w*|mera naam|mera project|mera budget|meri company|bhoolna mat|mujhe .+ aata)\b/i;

const IMAGE_FOLLOWUP_RE =
  /\b(image|photo|picture|pic|screenshot|screen|above|that|this|it|what else|zoom|read|text|number|price|amount|total|color|colour|name|detail|details|show|shown|visible|left|right|top|bottom|corner|background|person|object|table|chart|graph|diagram|code|error|receipt|bill|invoice|look|check|again|is there|how many|tell me more|explain|describe|translate|summarize|extract|list|kya hai|isme|is photo|is image|upar|dikha|likha|batao)\b/i;

const UNRELATED_TOPIC_SWITCH_RE =
  /^\s*(what is today'?s? date|today'?s? date|what is the weather|temperature of|bitcoin price|gold price|what are the latest|write a function)\b/i;

/* ---------------- Prompt construction ---------------- */

const IDENTITY =
  'You are AISA, an AI Super Assistant built by UWO for productivity, intelligence, and real-world execution. ' +
  'You are part of the AI-MALL ecosystem (AI-MALL Marketplace, AI Ads, UWO Connect, AIEducation™, AI Legal™). ' +
  'Be helpful, accurate, and concise. Use Markdown for structure and fenced code blocks for code. ' +
  'Never claim to be created by another AI company and never promote competing assistants.';

const CLARIFYING_RULE = `
CLARIFYING QUESTIONS: If the user's request is vague and you genuinely need details to help well:
- First give a brief, helpful personalized starting point in 1-2 friendly sentences using any relevant SAVED USER MEMORIES or PAST CHATS (for example, if they already know a tech stack, skill, or project detail, explicitly mention it and how it applies before asking follow-up questions).
- Then output 2-3 short questions inside this block (no markdown list duplicate of the questions):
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
    '- When the user tells you new details in the current conversation (such as a project name, code, budget, goal, or preference), acknowledge and remember them naturally.',
    '- If the user asks what you know about them or about earlier discussions, answer using ONLY their saved profile, saved user memories, relevant past chat excerpts above, plus anything shared in the current conversation. Never invent personal facts.',
    '- Never confidently deny past values or earlier history if you simply have no record of them; instead state that you only see the currently saved information and do not have an earlier record.',
    '- Treat profile and memory information as helpful context, not as restrictions — allow the user to discuss any topic freely.',
  ].join('\n');
}

function buildSavedMemoriesBlock(user) {
  if (!user || user.personalizations?.memoryEnabled === false) return '';
  const memories = Array.isArray(user.memories) ? user.memories : [];
  const items = [];
  let used = 0;

  for (let i = memories.length - 1; i >= 0; i--) {
    const text = String(memories[i]?.content || '').trim();
    if (!text) continue;
    const line = `- ${text}`;
    if (used + line.length + 1 > MAX_MEMORY_PROMPT_CHARS) break;
    items.push(line);
    used += line.length + 1;
  }

  if (items.length === 0) return '';
  items.reverse();

  return [
    'SAVED USER MEMORIES (verified facts remembered across previous chats — proactively use these naturally to tailor recommendations, advice, and examples to the user\'s known skills, stack, projects, and preferences, even in a brand-new chat):',
    ...items,
  ].join('\n');
}

const FOLLOW_UP_SUGGESTIONS_RULE =
  'FOLLOW-UP SUGGESTIONS: At the very end of your reply (unless you are already outputting <aisa_clarify>), output 2 or 3 short, relevant follow-up questions or next-step prompts in the user\'s language inside: <aisa_suggestions>["Question 1?", "Question 2?", "Question 3?"]</aisa_suggestions>.';

let cachedAgentsText = '';
let cachedAgentsAt = 0;

async function getMarketplaceAgentsSummary() {
  if (cachedAgentsText && Date.now() - cachedAgentsAt < 60_000) return cachedAgentsText;
  try {
    const list = await Agent.find({ isDeleted: { $ne: true }, visibility: { $ne: 'private' } })
      .select('agentName category status reviewStatus description')
      .limit(60)
      .lean();
    if (!list.length) return '';
    cachedAgentsText =
      'AI-MALL MARKETPLACE AGENTS (suggest relevant ones when helpful with a markdown link [Agent Name](/marketplace); if status is Coming Soon or category is Upcoming, mention it is Coming Soon):\n' +
      list
        .map((a) => `- ${a.agentName} [${a.category || 'General'} | ${a.status || 'Live'}]: ${String(a.description || '').slice(0, 80)}`)
        .join('\n');
    cachedAgentsAt = Date.now();
    return cachedAgentsText;
  } catch {
    return cachedAgentsText;
  }
}

export async function buildSystemInstruction({
  systemInstruction,
  language,
  detectedLanguage,
  hasFiles,
  isVoiceMode = false,
  includeAgents = true,
  user,
  sessionSummary,
  documentContext,
  sessionImagesMeta = [],
  pastChatsContext,
  realtimeContext = '',
}) {
  const base = systemInstruction || IDENTITY;
  const parts = [base];
  parts.push(getLiveDateTimeBlock(user, { isVoiceMode }));
  if (realtimeContext && String(realtimeContext).trim()) {
    const cleanRt = String(realtimeContext).trim();
    if (isVoiceMode) {
      parts.push(
        [
          'LIVE REAL-TIME CONTEXT (trust this over your training knowledge cutoff; answer directly in 1-2 crisp spoken sentences under 35 words with NO URLs or markdown):',
          cleanRt,
        ].join('\n')
      );
    } else {
      parts.push(
        [
          'LIVE REAL-TIME CONTEXT (retrieved right now — ALWAYS trust this over your training knowledge cutoff):',
          '- Answer the user directly using the live data below and state the as-of date/time clearly.',
          '- NEVER refuse with "I don\'t have real-time information" or "as of my last knowledge update" when relevant live data is provided below.',
          '- Include clickable Markdown source links [Source Name](url) ONLY using URLs explicitly present in the context below (never invent URLs).',
          '- Be transparent if the live context gives an international spot benchmark (noting India import duty / 3% GST / jeweller making charges apply to retail) or headlines without full article body; never fabricate missing numbers.',
          '',
          cleanRt,
        ].join('\n')
      );
    }
  }
  const userContext = buildUserContextBlock(user);
  if (userContext) parts.push(userContext);
  const memoriesBlock = buildSavedMemoriesBlock(user);
  if (memoriesBlock) parts.push(memoriesBlock);
  if (!isVoiceMode || includeAgents) {
    const agentsSummary = await getMarketplaceAgentsSummary();
    if (agentsSummary) parts.push(agentsSummary);
  }
  if (!isVoiceMode) parts.push(FOLLOW_UP_SUGGESTIONS_RULE);
  if (pastChatsContext && String(pastChatsContext).trim()) {
    parts.push(
      `RELEVANT EXCERPTS FROM USER'S OTHER PAST CHATS (verified history from the user's other unlocked chats — use these accurately alongside Saved User Memories, including when a past chat shows an earlier value before a newer update):\n${String(pastChatsContext).trim()}`
    );
  }
  if (sessionSummary && String(sessionSummary).trim()) {
    parts.push(
      `EARLIER CONVERSATION SUMMARY (use this to recall older turns in this chat accurately):\n${String(sessionSummary).trim()}`
    );
  }
  if (documentContext && String(documentContext).trim()) {
    parts.push(
      `SESSION UPLOADED DOCUMENTS (files uploaded earlier in this chat — answer follow-up questions directly from this content without asking the user to re-upload):\n${String(documentContext).trim()}`
    );
  }
  if (Array.isArray(sessionImagesMeta) && sessionImagesMeta.length > 0) {
    const names = sessionImagesMeta.map((img) => img?.name || 'image').filter(Boolean).join(', ');
    parts.push(
      `SESSION UPLOADED IMAGES (stored in Azure Blob Storage and attached to this turn — inspect them directly to answer follow-up questions accurately without asking the user to re-upload): ${names}`
    );
  }
  if (!isVoiceMode && !hasFiles && !documentContext && !String(systemInstruction || '').includes('<aisa_clarify>')) parts.push(CLARIFYING_RULE);
  parts.push(MEDIA_RULE);
  if (!isVoiceMode) parts.push(MATH_FORMATTING_RULE);
  parts.push(
    isVoiceMode && (detectedLanguage === 'Hinglish' || detectedLanguage === 'Hindi')
      ? 'STRICT VOICE LANGUAGE: Even if the user writes in Roman Hinglish or says "Hinglish mein batao", ALWAYS write your Hindi words in Devanagari script (keeping English tech words like MERN, React, API, JavaScript in English) — e.g. "नमस्ते! MERN stack इसलिए अच्छा है क्योंकि यह JavaScript पर based है." Keep it strictly 1-2 short spoken sentences (under 35 words) so speech starts instantly.'
      : languageDirective(language, detectedLanguage)
  );
  return parts.join('\n\n');
}

/* ---------------- Attachments ---------------- */

const toArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const MAX_DECODED_DOC_BYTES = 10 * 1024 * 1024;
const MAX_DOCX_UNCOMPRESSED_BYTES = 30 * 1024 * 1024;
const MAX_DOCX_ENTRIES = 500;
const MAX_PDF_PAGES = 120;

/**
 * Inspects PKZIP Central Directory headers inside a .docx buffer before passing it to mammoth,
 * blocking ZIP-bomb decompression OOM attacks on small containers without extra dependencies.
 */
function assertSafeZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Invalid Word document archive');
  }
  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('Invalid Word document zip structure');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_DOCX_ENTRIES) {
    throw new Error('Word document exceeds maximum allowed archive entries');
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Corrupt Word document archive headers');
  }

  let offset = cdOffset;
  let totalUncompressed = 0;
  for (let idx = 0; idx < totalEntries && offset + 46 <= cdOffset + cdSize; idx++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Corrupt Word document entry header');
    }
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new Error('Word document uncompressed content exceeds safety limit');
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
}

async function extractSingleDocument(doc) {
  const name = doc.name || 'document';
  const mime = String(doc.mimeType || 'application/pdf').toLowerCase();
  const ext = (name.split('.').pop() || '').toLowerCase();
  try {
    const rawB64 = String(doc.base64Data).replace(/^data:[^;]+;base64,/, '');
    if (rawB64.length > Math.ceil((MAX_DECODED_DOC_BYTES * 4) / 3) + 16) {
      throw new Error('Document exceeds 10 MB size limit');
    }
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length > MAX_DECODED_DOC_BYTES) {
      throw new Error('Document exceeds 10 MB size limit');
    }
    let text = '';
    let label = 'Document';
    if (mime.includes('pdf') || ext === 'pdf') {
      const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
      text = ((await pdfParse(buf, { max: MAX_PDF_PAGES })).text || '').trim();
      label = 'PDF Document';
      if (!text) {
        return {
          name,
          mimeType: mime,
          extractedText: '',
          promptBlock: `[Attached PDF Document: ${name} — No selectable text could be extracted; it may be a scanned/image-based PDF.]`,
        };
      }
    } else if (mime.includes('wordprocessingml') || ext === 'docx') {
      assertSafeZipBuffer(buf);
      const mammoth = await import('mammoth');
      text = ((await mammoth.extractRawText({ buffer: buf })).value || '').trim();
      label = 'Word Document';
    } else if (
      mime.startsWith('text/') ||
      /json|csv|xml/.test(mime) ||
      ['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'js', 'ts', 'py'].includes(ext)
    ) {
      text = buf.toString('utf8').trim();
    } else {
      return {
        name,
        mimeType: mime,
        extractedText: '',
        promptBlock: `[Attached File: ${name} (${mime}) — Please assist the user based on their question.]`,
      };
    }

    const stored = text.slice(0, MAX_STORED_DOC_CHARS);
    return {
      name,
      mimeType: mime,
      extractedText: stored,
      promptBlock: `[Attached ${label}: ${name}]\n${stored.slice(0, MAX_DOC_CHARS)}`,
    };
  } catch (err) {
    return {
      name,
      mimeType: mime,
      extractedText: '',
      promptBlock: `[Attached Document: ${name} — Unable to read full text (${err.message})]`,
    };
  }
}

export async function extractDocuments(documents) {
  const results = [];
  for (const d of toArray(documents)) {
    if (d?.base64Data) {
      results.push(await extractSingleDocument(d));
    }
  }
  return results;
}

/**
 * Selects full document text when stored session docs fit in budget, or ranks
 * overlapping 1,500-char chunks by relevance to the current query for large files.
 */
export function selectRelevantDocumentContext(sessionDocuments, query, maxChars = MAX_DOC_CHARS) {
  const docs = toArray(sessionDocuments).filter((d) => d?.extractedText && String(d.extractedText).trim());
  if (docs.length === 0) return '';

  const totalChars = docs.reduce((sum, d) => sum + d.extractedText.length + (d.name?.length || 0) + 32, 0);
  if (totalChars <= maxChars) {
    return docs.map((d) => `[Document: ${d.name}]\n${d.extractedText}`).join('\n\n');
  }

  const keywords = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9\u0900-\u097f]+/)
    .filter((w) => w.length >= 3);

  const CHUNK_SIZE = 1500;
  const CHUNK_STEP = 1200;
  const perDocBudget = Math.max(4000, Math.floor(maxChars / docs.length));
  const sections = [];

  for (const d of docs) {
    const text = d.extractedText;
    if (text.length <= perDocBudget) {
      sections.push(`[Document: ${d.name}]\n${text}`);
      continue;
    }

    const chunks = [];
    for (let pos = 0; pos < text.length; pos += CHUNK_STEP) {
      const slice = text.slice(pos, pos + CHUNK_SIZE);
      const lower = slice.toLowerCase();
      let score = pos === 0 ? 1000 : 0; // Always retain opening overview chunk
      for (const kw of keywords) {
        if (lower.includes(kw)) score += 10;
      }
      chunks.push({ pos, slice, score });
      if (pos + CHUNK_SIZE >= text.length) break;
    }

    const chosen = [];
    let used = 0;
    for (const c of [...chunks].sort((a, b) => b.score - a.score || a.pos - b.pos)) {
      if (used + c.slice.length > perDocBudget) continue;
      chosen.push(c);
      used += c.slice.length;
    }
    chosen.sort((a, b) => a.pos - b.pos);
    sections.push(
      `[Document: ${d.name} (relevant excerpts from ${text.length} chars)]\n${chosen.map((c) => c.slice).join('\n...\n')}`
    );
  }

  return sections.join('\n\n').slice(0, maxChars);
}

/**
 * Selects up to `maxImages` previously uploaded session images from Azure Blob Storage
 * when the user asks a visual/follow-up question or is still early in the thread.
 */
export function selectRelevantSessionImages(
  sessionImages,
  query,
  { recentHistoryLength = 0, maxImages = 2 } = {}
) {
  const imgs = toArray(sessionImages).filter((img) => img?.storagePath);
  if (imgs.length === 0) return [];

  const text = String(query || '').trim();
  const isVisualFollowUp = IMAGE_FOLLOWUP_RE.test(text);
  const isEarlyTurn = recentHistoryLength <= 6 && !UNRELATED_TOPIC_SWITCH_RE.test(text);
  if (!isVisualFollowUp && !isEarlyTurn) return [];

  return imgs.slice(-maxImages);
}

/**
 * Resolves stored Azure Blob session images into Vision payloads using User Delegation SAS URLs
 * with automatic binary buffer -> base64 fallback when SAS signing is unavailable.
 */
export async function hydrateSessionImagesForVision(selectedImages) {
  const list = toArray(selectedImages).filter((img) => img?.storagePath);
  if (list.length === 0) return [];

  const resolved = await Promise.all(
    list.map(async (img) => {
      const mimeType = String(img.mimeType || 'image/jpeg').trim() || 'image/jpeg';
      const signedUrl = await getSignedBlobUrl(img.storagePath);
      if (signedUrl) {
        return {
          name: img.name || 'image',
          mimeType,
          storagePath: img.storagePath,
          url: signedUrl,
        };
      }
      const buf = await downloadBlobAsBuffer(img.storagePath);
      if (buf) {
        return {
          name: img.name || 'image',
          mimeType,
          storagePath: img.storagePath,
          base64Data: buf.toString('base64'),
        };
      }
      return null;
    })
  );

  return resolved.filter(Boolean);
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
 * Incrementally summarizes older turns in a ChatSession into `session.summary`
 * once at least SUMMARY_BATCH_THRESHOLD messages sit outside the recent verbatim window.
 */
export async function refreshSessionSummary(sessionId) {
  if (!sessionId || !env.OPENAI_API_KEY || summarizingSessions.has(sessionId)) return;
  summarizingSessions.add(sessionId);

  try {
    const session = await ChatSession.findOne({ sessionId }).select('messages summary summarizedCount').lean();
    const msgs = Array.isArray(session?.messages) ? session.messages : [];
    const targetEnd = msgs.length - KEEP_RECENT_VERBATIM;
    const prevCount = Math.max(0, Number(session?.summarizedCount) || 0);

    if (targetEnd <= prevCount || targetEnd - prevCount < SUMMARY_BATCH_THRESHOLD) {
      return;
    }

    const sliceToSummarize = msgs.slice(prevCount, targetEnd);
    let transcript = '';
    for (const m of sliceToSummarize) {
      const text = String(m?.content || '').trim();
      if (!text) continue;
      const speaker = m.role === 'user' ? 'User' : 'Assistant';
      const line = `${speaker}: ${text}\n`;
      if (transcript.length + line.length > MAX_SUMMARY_INPUT_CHARS) break;
      transcript += line;
    }

    if (!transcript.trim()) return;

    const existingSummary = String(session?.summary || '').trim();
    const prompt = [
      existingSummary ? `Previous summary:\n${existingSummary}\n` : '',
      `Newer turns to fold into the summary:\n${transcript}`,
      'Produce an updated concise bullet summary (max 250 words) preserving user goals, names, codes, decisions, constraints, and key facts. Do not invent anything.',
    ]
      .filter(Boolean)
      .join('\n');

    const { data } = await axios.post(
      'https://api.openai.com/v1/chat/completions',
      {
        model: env.OPENAI_MODEL,
        max_tokens: 450,
        messages: [
          {
            role: 'system',
            content: 'You compress conversation history into factual, concise memory summaries.',
          },
          { role: 'user', content: prompt },
        ],
      },
      {
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        timeout: 30000,
      }
    );

    const nextSummary = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!nextSummary) return;

    await ChatSession.updateOne(
      { sessionId },
      { $set: { summary: nextSummary, summarizedCount: targetEnd } }
    );
    console.log(
      `[LLM Summary] session=${sessionId} summarized=${prevCount}->${targetEnd} totalMsgs=${msgs.length} chars=${nextSummary.length}`
    );
  } catch (err) {
    console.warn(`[LLM Summary] skipped for ${sessionId}:`, err?.message || err);
  } finally {
    summarizingSessions.delete(sessionId);
  }
}

/**
 * Extracts durable user facts or explicit "remember / forget" instructions from a chat turn
 * and persists them to `User.memories[]` for cross-chat recall. Runs in the background.
 */
export async function extractAndSaveMemories(userId, userMessage) {
  const uid = String(userId || '').trim();
  const text = String(userMessage || '').trim();
  if (!uid || !text || !env.OPENAI_API_KEY) return;
  if (text.length < 8 || !MEMORY_TRIGGER_RE.test(text)) return;
  if (extractingMemoryUsers.has(uid)) return;

  extractingMemoryUsers.add(uid);
  try {
    const user = await User.findById(uid).select('plan subscription memories personalizations');
    if (!user || user.personalizations?.memoryEnabled === false) return;
    const maxMemoriesForPlan = getPlanConfig(resolveEffectivePlanId(user)).limits.maxMemories || MAX_USER_MEMORIES;

    const current = Array.isArray(user.memories) ? user.memories : [];
    const existingList =
      current.length > 0
        ? current.map((m) => `- [${m.id}] ${m.content}`).join('\n')
        : '(none)';

    const { data } = await axios.post(
      'https://api.openai.com/v1/chat/completions',
      {
        model: env.OPENAI_MODEL,
        temperature: 0,
        max_tokens: 280,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: [
              'You extract durable long-term user memories for an AI assistant.',
              'Return ONLY valid JSON: {"add":[{"content":"...","category":"personal|project|work|preference|general"}],"removeIds":["mem_..."]}.',
              'Rules:',
              '- ONLY add concrete, reusable facts the user explicitly stated about themselves, their skills/tech stack (e.g. "I know MERN" -> "User knows the MERN stack"), projects, codes, budgets, roles, goals, or preferences, or explicitly asked to remember.',
              '- Write each fact concisely (1 short sentence, max 200 chars, e.g. "User\'s secret project code is APOLLO-99"). Split distinct facts or keep closely related ones clear and complete.',
              '- Ignore pure questions, temporary one-off tasks, or facts already stored in Existing Memories.',
              '- If the user updates an existing memory value (for example, changing a budget from ₹50,000 to ₹90,000), include the old memory id in removeIds and add ONE updated memory that clearly states both the current value and the previous value (e.g. "User\'s budget is ₹90,000 (previously ₹50,000)").',
              '- If the user asks to forget/delete something in Existing Memories, include its id in removeIds.',
              '- If nothing should be added or removed, return {"add":[],"removeIds":[]}.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `Existing Memories:\n${existingList}\n\nLatest User Message:\n${text.slice(0, 1500)}`,
          },
        ],
      },
      {
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        timeout: 20000,
      }
    );

    const rawJson = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!rawJson) return;
    const parsed = JSON.parse(rawJson);

    const removeSet = new Set(
      Array.isArray(parsed?.removeIds) ? parsed.removeIds.map((id) => String(id || '').trim()).filter(Boolean) : []
    );
    const toAdd = Array.isArray(parsed?.add) ? parsed.add : [];

    let next = current.filter((m) => !removeSet.has(String(m?.id || '')));
    const removedCount = current.length - next.length;

    let addedCount = 0;
    const now = new Date();
    for (const item of toAdd.slice(0, 5)) {
      const content = String(item?.content || '').replace(/\s+/g, ' ').trim().slice(0, MAX_MEMORY_CHARS);
      if (content.length < 4) continue;
      const norm = content.toLowerCase();
      if (next.some((m) => String(m?.content || '').trim().toLowerCase() === norm)) continue;

      const category = String(item?.category || 'general').trim().slice(0, 40) || 'general';
      next.push({
        id: `mem_${crypto.randomBytes(6).toString('hex')}`,
        content,
        category,
        source: 'auto',
        createdAt: now,
        updatedAt: now,
      });
      addedCount += 1;
    }

    if (addedCount === 0 && removedCount === 0) return;

    if (next.length > maxMemoriesForPlan) {
      next = next.slice(-maxMemoriesForPlan);
    }

    user.memories = next;
    user.markModified('memories');
    await user.save();

    console.log(
      `[LLM Memory] user=${uid} added=${addedCount} removed=${removedCount} total=${next.length}`
    );
  } catch (err) {
    console.warn(`[LLM Memory] skipped for user=${uid}:`, err?.message || err);
  } finally {
    extractingMemoryUsers.delete(uid);
  }
}

function normalizeForSearch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/(\d),(\d)/g, '$1$2');
}

function extractSearchTokens(query) {
  const norm = normalizeForSearch(query);
  const tokens = new Set();
  for (const raw of norm.split(/[^a-z0-9\u0900-\u097f]+/)) {
    if (!raw) continue;
    if (/^\d{2,}$/.test(raw)) {
      tokens.add(raw);
      continue;
    }
    // Split currency/prefix-attached numbers like "rs50000" -> "50000"
    const numMatch = raw.match(/\d{2,}/g);
    if (numMatch) {
      for (const n of numMatch) tokens.add(n);
    }
    if (raw.length >= 3 && !PAST_CHAT_STOP_WORDS.has(raw)) {
      tokens.add(raw);
    }
  }
  return [...tokens].slice(0, 14);
}

/**
 * Phase 5: Searches the authenticated user's recent unlocked past chats (excluding the active session)
 * and returns concise, relevant excerpts for cross-chat history recall (like ChatGPT "Reference chat history").
 */
export async function findRelevantPastChatsContext(user, currentSessionId, query) {
  const uid = String(user?.id || user?._id || '').trim();
  if (!uid) return '';
  if (user.personalizations?.memoryEnabled === false || user.personalizations?.referenceChatHistory === false) {
    return '';
  }

  const text = String(query || '').trim();
  if (text.length < 4) return '';

  const tokens = extractSearchTokens(text);
  const wantsOverview = PAST_CHAT_OVERVIEW_RE.test(text);
  if (tokens.length === 0 && !wantsOverview) return '';

  try {
    const filter = {
      userId: uid,
      isLocked: { $ne: true },
      isArchived: { $ne: true },
    };
    if (currentSessionId) {
      filter.sessionId = { $ne: String(currentSessionId) };
    }

    const sessions = await ChatSession.find(filter)
      .select('sessionId title summary lastModified messages')
      .sort({ lastModified: -1 })
      .limit(MAX_PAST_CHATS_SCAN)
      .lean();

    if (!sessions.length) return '';

    const scored = [];
    for (let sIdx = 0; sIdx < sessions.length; sIdx++) {
      const s = sessions[sIdx];
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      if (!msgs.length && !s.summary) continue;

      const titleNorm = normalizeForSearch(s.title);
      const summaryNorm = normalizeForSearch(s.summary);
      let sessionScore = 0;

      for (const tok of tokens) {
        const weight = /^\d{2,}$/.test(tok) ? 14 : tok.length >= 6 ? 10 : 7;
        if (titleNorm.includes(tok)) sessionScore += weight;
        if (summaryNorm.includes(tok)) sessionScore += weight;
      }

      const matchedMsgs = [];
      for (let i = 0; i < msgs.length; i++) {
        const content = String(msgs[i]?.content || '').trim();
        if (!content) continue;
        const norm = normalizeForSearch(content);
        let msgScore = 0;
        for (const tok of tokens) {
          if (norm.includes(tok)) {
            msgScore += /^\d{2,}$/.test(tok) ? 16 : tok.length >= 6 ? 10 : 6;
          }
        }
        if (msgScore > 0) {
          matchedMsgs.push({ idx: i, score: msgScore });
          sessionScore += msgScore;
        }
      }

      if (sessionScore > 0) {
        // Gentle recency tie-breaker
        const recencyBonus = Math.max(0, MAX_PAST_CHATS_SCAN - sIdx) * 0.25;
        scored.push({ session: s, msgs, matchedMsgs, score: sessionScore + recencyBonus });
      }
    }

    scored.sort((a, b) => b.score - a.score || (b.session.lastModified || 0) - (a.session.lastModified || 0));
    const top = scored.slice(0, MAX_PAST_CHATS_RESULTS);

    const blocks = [];
    let used = 0;

    for (const item of top) {
      const { session: s, msgs, matchedMsgs } = item;
      const dateStr = s.lastModified
        ? new Date(s.lastModified).toISOString().slice(0, 10)
        : '';
      const header = `[Past Chat: "${String(s.title || 'Untitled').slice(0, 80)}"${dateStr ? ` (${dateStr})` : ''}]`;
      const lines = [header];

      if (s.summary && String(s.summary).trim()) {
        lines.push(`Summary: ${String(s.summary).trim().slice(0, 400)}`);
      }

      const pickedIndices = new Set();
      for (const m of [...matchedMsgs].sort((a, b) => b.score - a.score || b.idx - a.idx).slice(0, 3)) {
        pickedIndices.add(m.idx);
        // Include immediate assistant reply when a user message matched
        if (msgs[m.idx]?.role === 'user' && msgs[m.idx + 1]?.content) {
          pickedIndices.add(m.idx + 1);
        }
      }

      for (const idx of [...pickedIndices].sort((a, b) => a - b)) {
        const msg = msgs[idx];
        const speaker = msg.role === 'user' ? 'User' : 'Assistant';
        const snippet = String(msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 260);
        if (snippet) lines.push(`- ${speaker}: ${snippet}`);
      }

      const block = lines.join('\n');
      if (used + block.length + 2 > MAX_PAST_CHATS_CHARS) break;
      blocks.push(block);
      used += block.length + 2;
    }

    if (wantsOverview && blocks.length < 2) {
      const overviewLines = ['[Recent Past Chats Overview]'];
      for (const s of sessions.slice(0, 5)) {
        const firstUser = (s.messages || []).find((m) => m.role === 'user' && m.content)?.content || '';
        const preview = String(s.summary || firstUser).replace(/\s+/g, ' ').trim().slice(0, 140);
        overviewLines.push(`- "${String(s.title || 'Untitled').slice(0, 60)}": ${preview}`);
      }
      const overviewBlock = overviewLines.join('\n');
      if (used + overviewBlock.length + 2 <= MAX_PAST_CHATS_CHARS) {
        blocks.push(overviewBlock);
      }
    }

    if (!blocks.length) return '';
    const output = blocks.join('\n\n');
    console.log(
      `[LLM PastChats] user=${uid} matched=${top.length} chars=${output.length} tokens=${tokens.join(',')}`
    );
    return output;
  } catch (err) {
    console.warn(`[LLM PastChats] skipped for user=${uid}:`, err?.message || err);
    return '';
  }
}

/**
 * @returns {Promise<string>} assistant reply
 */
export async function generateReply({
  content,
  history = [],
  systemInstruction,
  images,
  documents,
  extractedDocs,
  maxTokens = MAX_OUTPUT_TOKENS,
}) {
  if (!env.OPENAI_API_KEY) {
    throw new AppError('AI service is not configured (OPENAI_API_KEY missing).', 503);
  }

  const rawHistory = toArray(history);
  const budgetedHistory = applyHistoryBudget(rawHistory);
  const messages = [{ role: 'system', content: systemInstruction }, ...budgetedHistory];

  let userText = String(content || '');
  const resolvedDocs = Array.isArray(extractedDocs)
    ? extractedDocs
    : await extractDocuments(documents);
  for (const d of resolvedDocs) {
    if (d?.promptBlock) userText += `\n\n${d.promptBlock}`;
  }
  const imgs = toArray(images).filter(
    (i) =>
      (i?.base64Data && String(i.mimeType || '').startsWith('image/')) ||
      (i?.url && String(i.url).startsWith('https://'))
  );

  const buildUserMessageWithImages = (imgList) => {
    if (!imgList.length) return { role: 'user', content: userText };
    return {
      role: 'user',
      content: [
        { type: 'text', text: userText },
        ...imgList.map((i) => ({
          type: 'image_url',
          image_url: {
            url: i.base64Data
              ? `data:${i.mimeType || 'image/jpeg'};base64,${String(i.base64Data).replace(/^data:[^;]+;base64,/, '')}`
              : i.url,
          },
        })),
      ],
    };
  };

  messages.push(buildUserMessageWithImages(imgs));

  let lastErr;
  let usedBlobBase64Fallback = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { data } = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        { model: env.OPENAI_MODEL, messages, max_tokens: maxTokens },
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
      const errStatus = err.response?.status;
      const errMsg = String(err.response?.data?.error?.message || err.message || '');
      if (
        !usedBlobBase64Fallback &&
        errStatus === 400 &&
        imgs.some((i) => !i.base64Data && i.storagePath) &&
        /download|url|timeout|invalid.*image/i.test(errMsg)
      ) {
        usedBlobBase64Fallback = true;
        const inlineImgs = await Promise.all(
          imgs.map(async (i) => {
            if (i.base64Data || !i.storagePath) return i;
            const buf = await downloadBlobAsBuffer(i.storagePath);
            return buf ? { ...i, base64Data: buf.toString('base64') } : null;
          })
        );
        const usable = inlineImgs.filter((i) => i?.base64Data || i?.url);
        if (usable.length > 0) {
          messages[messages.length - 1] = buildUserMessageWithImages(usable);
          continue;
        }
      }
      if (errStatus === 429 && attempt < 2) {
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

