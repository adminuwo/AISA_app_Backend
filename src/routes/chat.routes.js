import { Router } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import ChatSession from '../models/ChatSession.js';
import GuestUsage from '../models/GuestUsage.js';
import User from '../models/User.js';
import { env } from '../config/env.js';
import { optionalVerifyToken, verifyToken } from '../middleware/auth.js';
import {
  buildSystemInstruction,
  extractAndSaveMemories,
  extractDocuments,
  findRelevantPastChatsContext,
  generateReply,
  postProcessReply,
  refreshSessionSummary,
  selectRelevantDocumentContext,
} from '../services/llm.service.js';
import { uploadChatAttachment } from '../services/avatar.service.js';
import { detectLanguage, escapeHtml } from '../utils/helpers.js';

const router = Router();

const LIST_FIELDS =
  'sessionId title lastModified userId guestId isPinned pinnedAt isLocked isArchived projectName shareId isShared createdAt updatedAt';
const err = (res, status, error) => res.status(status).json({ error, message: error });
const PIN_RE = /^\d{4}$/;

/**
 * Identity of the caller. Logged-in users are identified by JWT. Guests are identified by the
 * X-Device-Fingerprint header (the mobile app keeps no cookies).
 */
function identity(req) {
  const fp = String(req.headers['x-device-fingerprint'] || '').trim();
  const guestId = fp ? `guest_${fp}` : null;
  return { userId: req.user?.id || null, guestId };
}

/** Mongo filter for sessions the caller owns. */
function ownerFilter(req) {
  const { userId, guestId } = identity(req);
  if (userId) return { userId };
  if (guestId) return { guestId, userId: null };
  return null;
}

/** True if the caller may access this session; links guest-owned sessions to the user. */
async function authorize(req, session) {
  const { userId, guestId } = identity(req);
  if (userId) {
    if (session.userId) return String(session.userId) === userId;
    if (!session.guestId || session.guestId === guestId) {
      session.userId = userId;
      await session.save();
      await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: session._id } });
      return true;
    }
    return false;
  }
  if (guestId) return !session.userId && session.guestId === guestId;
  return false;
}

const genSessionId = () => `sess_${crypto.randomBytes(8).toString('hex')}`;

/**
 * Resolves the authoritative conversation history and summary for a chat turn.
 * Prefers stored DB messages (+ rolling summary) when `sessionId` matches the current branch,
 * and falls back to client-supplied `history` when editing/branching or on unsaved sessions.
 */
async function resolveSessionContext(req, sessionId, clientHistory) {
  const fallback = Array.isArray(clientHistory) ? clientHistory : [];
  if (!sessionId) return { history: fallback, summary: '', sessionDocuments: [] };

  const session = await ChatSession.findOne({ sessionId }).select(
    'userId guestId messages summary summarizedCount sessionDocuments'
  );
  if (!session || !(await authorize(req, session))) {
    return { history: fallback, summary: '', sessionDocuments: [] };
  }

  const sessionDocuments = Array.isArray(session.sessionDocuments) ? session.sessionDocuments : [];
  const dbMsgs = Array.isArray(session.messages) ? session.messages : [];
  if (dbMsgs.length === 0) {
    return { history: fallback, summary: session.summary || '', sessionDocuments };
  }

  // Respect client branch history if user edited/regenerated an earlier message
  if (fallback.length > 0) {
    const lastClient = String(fallback[fallback.length - 1]?.content ?? fallback[fallback.length - 1]?.text ?? '').trim();
    const lastDb = String(dbMsgs[dbMsgs.length - 1]?.content ?? '').trim();
    if (lastClient && lastDb && lastClient !== lastDb) {
      return { history: fallback, summary: '', sessionDocuments };
    }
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

const MAX_SESSION_DOCUMENTS = 5;

async function persistSessionDocuments(req, sessionId, extractedDocs) {
  if (!sessionId || !Array.isArray(extractedDocs)) return;
  const storable = extractedDocs
    .filter((d) => d?.extractedText)
    .map((d) => ({
      name: d.name || 'document',
      mimeType: d.mimeType || '',
      extractedText: d.extractedText,
      charCount: d.extractedText.length,
      uploadedAt: Date.now(),
    }));
  if (storable.length === 0) return;

  const { userId, guestId } = identity(req);
  if (!userId && !guestId) return;

  const existing = await ChatSession.findOne({ sessionId }).select('userId guestId sessionDocuments');
  if (existing && !(await authorize(req, existing))) return;

  const prev = Array.isArray(existing?.sessionDocuments) ? existing.sessionDocuments : [];
  const newNames = new Set(storable.map((d) => d.name));
  const merged = [...prev.filter((d) => !newNames.has(d.name)), ...storable].slice(-MAX_SESSION_DOCUMENTS);

  const $set = { sessionDocuments: merged, lastModified: Date.now() };
  if (userId) $set.userId = userId;
  else $set.guestId = guestId;

  const session = await ChatSession.findOneAndUpdate(
    { sessionId },
    { $set },
    { new: true, upsert: true }
  );
  if (userId && session?._id) {
    await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: session._id } });
  }
}

/* ============================ POST /api/chat ============================ */
router.post('/', optionalVerifyToken, async (req, res, next) => {
  try {
    const b = req.body || {};
    const content = String(b.content ?? b.message ?? '').trim();
    if (!content) return err(res, 400, 'content is required');

    const images = b.image ?? b.images;
    const documents = b.document ?? b.documents;
    const hasFiles = Boolean(
      (Array.isArray(images) ? images.length : images) || (Array.isArray(documents) ? documents.length : documents)
    );

    // Enforce guest & free-plan limits
    const guestFp = String(req.headers['x-device-fingerprint'] || req.ip || 'anon').trim();
    if (!req.user) {
      if (hasFiles) {
        return res.status(403).json({
          error: 'GUEST_MEDIA_NOT_ALLOWED',
          message: 'Please log in or create an account to upload media.',
        });
      }
      const g = await GuestUsage.findOne({ fingerprint: guestFp }).lean();
      if ((g?.chatCount || 0) >= 4) {
        return res.status(403).json({
          error: 'GUEST_CHAT_LIMIT_REACHED',
          message: 'You have used your 4 free guest chats. Please log in or create an account to continue.',
        });
      }
    } else if (!req.user.plan || req.user.plan === 'free') {
      const chatCount = req.user.usage?.chatCount || 0;
      const mediaCount = req.user.usage?.mediaUploadCount || 0;
      if (chatCount >= 15) {
        return res.status(403).json({
          error: 'FREE_CHAT_LIMIT_REACHED',
          message: 'You have reached your 15 free chat limit. Please upgrade your plan to continue.',
        });
      }
      if (hasFiles && mediaCount >= 4) {
        return res.status(403).json({
          error: 'FREE_MEDIA_LIMIT_REACHED',
          message: 'You have reached your 4 free media upload limit. Please upgrade your plan to upload more.',
        });
      }
    }

    const detectedLanguage = detectLanguage(content);
    const {
      history: resolvedHistory,
      summary: sessionSummary,
      sessionDocuments,
    } = await resolveSessionContext(req, b.sessionId, b.history);

    const extractedDocs = await extractDocuments(documents);
    if (extractedDocs.length > 0 && b.sessionId) {
      await persistSessionDocuments(req, b.sessionId, extractedDocs).catch((docErr) => {
        console.warn('[chat.docs] failed to persist session documents:', docErr?.message || docErr);
      });
    }

    // Avoid duplicating a newly uploaded doc in both systemInstruction and userText
    const freshNames = new Set(extractedDocs.map((d) => d.name));
    const priorDocs = sessionDocuments.filter((d) => !freshNames.has(d.name));
    const documentContext = selectRelevantDocumentContext(priorDocs, content);
    const pastChatsContext = req.user
      ? await findRelevantPastChatsContext(req.user, b.sessionId, content)
      : '';

    const reply = await generateReply({
      content,
      history: resolvedHistory,
      images,
      extractedDocs,
      systemInstruction: await buildSystemInstruction({
        systemInstruction: b.systemInstruction,
        language: b.language,
        detectedLanguage,
        hasFiles: hasFiles || Boolean(documentContext),
        user: req.user,
        sessionSummary,
        documentContext,
        pastChatsContext,
      }),
    });

    if (!req.user) {
      await GuestUsage.updateOne(
        { fingerprint: guestFp },
        { $inc: { chatCount: 1 } },
        { upsert: true }
      );
    } else if (!req.user.plan || req.user.plan === 'free') {
      await User.updateOne(
        { _id: req.user.id },
        { $inc: { 'usage.chatCount': 1, ...(hasFiles ? { 'usage.mediaUploadCount': 1 } : {}) } }
      );
    }

    if (req.user?.id && req.user.personalizations?.memoryEnabled !== false) {
      void extractAndSaveMemories(req.user.id, content);
    }

    res.json({
      reply: postProcessReply(reply),
      detectedMode: hasFiles ? 'FILE_ANALYSIS' : 'NORMAL_CHAT',
      language: detectedLanguage,
    });
  } catch (e) {
    if (e.statusCode) {
      return res.status(e.statusCode).json({ error: e.message, message: e.message, ...(e.details ? { details: e.details } : {}) });
    }
    next(e);
  }
});

/* ============================ GET /api/chat ============================ */
router.get('/', optionalVerifyToken, async (req, res, next) => {
  try {
    const filter = ownerFilter(req);
    if (!filter) return res.json([]);
    const sessions = await ChatSession.find(filter).select(LIST_FIELDS).sort({ lastModified: -1 }).lean();
    res.json(sessions);
  } catch (e) {
    next(e);
  }
});

/* ===================== lock PIN (before /:sessionId) ===================== */
router.get('/lock-pin/status', verifyToken, async (req, res, next) => {
  try {
    const u = await User.findById(req.user.id).select('+chatLockPinHash');
    res.json({ hasPin: Boolean(u?.chatLockPinHash) });
  } catch (e) {
    next(e);
  }
});

router.post('/lock-pin/setup', verifyToken, async (req, res, next) => {
  try {
    const pin = String(req.body?.pin ?? '').trim();
    const confirmPin = String(req.body?.confirmPin ?? '').trim();
    if (!PIN_RE.test(pin)) return err(res, 400, 'PIN must be exactly 4 digits.');
    if (pin !== confirmPin) return err(res, 400, 'PIN and confirm PIN do not match.');
    const hash = await bcrypt.hash(pin, await bcrypt.genSalt(10));
    const u = await User.findByIdAndUpdate(req.user.id, { chatLockPinHash: hash });
    if (!u) return err(res, 404, 'User account not found.');
    res.json({ success: true, hasPin: true });
  } catch (e) {
    next(e);
  }
});

router.post('/lock-pin/verify', verifyToken, async (req, res, next) => {
  try {
    const pin = String(req.body?.pin ?? '').trim();
    if (!PIN_RE.test(pin)) return err(res, 400, 'Please enter a valid 4-digit PIN.');
    const u = await User.findById(req.user.id).select('+chatLockPinHash');
    if (!u?.chatLockPinHash) return err(res, 400, 'No chat lock PIN has been created yet.');
    if (!(await bcrypt.compare(pin, u.chatLockPinHash))) return err(res, 401, 'Incorrect 4-digit PIN. Please try again.');
    res.json({ success: true, verified: true });
  } catch (e) {
    next(e);
  }
});

/* ============================ Shared chats ============================ */
const shareLookup = (shareId) => ({ $or: [{ shareId }, { sessionId: shareId, isShared: true }] });

router.get('/shared/:shareId', optionalVerifyToken, async (req, res, next) => {
  try {
    const shareId = req.params.shareId;
    const session = await ChatSession.findOne(shareLookup(shareId)).lean();
    if (!session || !session.isShared) return err(res, 404, 'Shared chat session not found');

    const wantsJson =
      req.query.format === 'json' ||
      (String(req.headers.accept || '').includes('application/json') && !String(req.headers.accept).includes('text/html'));

    if (wantsJson) {
      if (!req.user) {
        return res.status(401).json({
          requiresAuth: true,
          shareId,
          title: session.title || 'AISA™ Chat',
          messageCount: session.messages?.length || 0,
          error: 'Please create an AISA™ account or sign in to view and continue this shared chat.',
          message: 'Please create an AISA™ account or sign in to view and continue this shared chat.',
        });
      }
      return res.json({ sessionId: session.sessionId, shareId, title: session.title, messages: session.messages });
    }

    const id = encodeURIComponent(shareId);
    const title = escapeHtml(session.title || 'AISA™ Chat');
    const count = session.messages?.length || 0;
    res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title} — AISA™</title>
<style>body{font-family:Arial,sans-serif;background:#0f172a;color:#e5e7eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1e293b;border-radius:16px;padding:28px;max-width:420px;text-align:center}a.btn{display:block;margin:10px 0;padding:12px;border-radius:10px;background:#6366f1;color:#fff;text-decoration:none;font-weight:600}
a.alt{background:#334155}</style></head><body><div class="card">
<h2>${title}</h2><p>A shared AISA™ conversation with ${count} message${count === 1 ? '' : 's'}.</p>
<a class="btn" href="aimall://signup?shareId=${id}">Sign up to view</a>
<a class="btn alt" href="aimall://login?shareId=${id}">Log in</a>
<a class="btn alt" href="aimall://?shareId=${id}">Open in app</a>
<a class="btn alt" href="https://play.google.com/store/apps/details?id=com.uwo.aisa">Get the app</a>
</div></body></html>`);
  } catch (e) {
    next(e);
  }
});

router.post('/shared/:shareId/continue', verifyToken, async (req, res, next) => {
  try {
    const shareId = req.params.shareId;
    const source = await ChatSession.findOne(shareLookup(shareId));
    if (!source || !source.isShared) return err(res, 404, 'Shared chat session not found');
    const userId = req.user.id;
    const canonical = source.shareId || shareId;

    if (source.userId && String(source.userId) === userId) {
      return res.json({ success: true, sessionId: source.sessionId, title: source.title, messages: source.messages, forked: false });
    }
    const existing = await ChatSession.findOne({ userId, forkedFromShareId: canonical });
    if (existing) {
      await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: existing._id } });
      return res.json({ success: true, sessionId: existing.sessionId, title: existing.title, messages: existing.messages, forked: true });
    }

    const now = Date.now();
    const messages = source.messages
      .filter((m) => m.content)
      .map((m, i) => ({
        id: `shared_${now}_${i}`,
        role: m.role === 'user' ? 'user' : 'model',
        content: m.content,
        timestamp: now,
        attachments: m.attachments,
        imageUrl: m.imageUrl,
        videoUrl: m.videoUrl,
      }));
    const fork = await ChatSession.create({
      sessionId: genSessionId(),
      userId,
      title: source.title || 'Shared AISA™ Chat',
      messages,
      forkedFromShareId: canonical,
      lastModified: now,
    });
    await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: fork._id } });

    res.json({ success: true, sessionId: fork.sessionId, title: fork.title, messages: fork.messages, forked: true });
  } catch (e) {
    next(e);
  }
});

/* ===================== POST /:sessionId/share ===================== */
router.post('/:sessionId/share', optionalVerifyToken, async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const filter = /^[a-f\d]{24}$/i.test(sessionId) ? { $or: [{ sessionId }, { _id: sessionId }] } : { sessionId };
    let session = await ChatSession.findOne(filter);

    if (session) {
      if (!(await authorize(req, session))) return err(res, 403, 'Access denied');
      if (!session.shareId) session.shareId = crypto.randomBytes(8).toString('hex');
      session.isShared = true;
      session.sharedAt = new Date();
      await session.save();
    } else if (Array.isArray(req.body?.messages) && req.body.messages.length) {
      const { userId, guestId } = identity(req);
      if (!userId && !guestId) return err(res, 401, 'Unauthorized');
      const messages = req.body.messages
        .filter((m) => m?.content)
        .map((m, i) => ({
          id: m.id || `share_${Date.now()}_${i}`,
          role: m.role === 'assistant' || m.role === 'model' ? 'model' : 'user',
          content: String(m.content),
          timestamp: Date.now(),
        }));
      if (!messages.length) return err(res, 404, 'Session not found');
      session = await ChatSession.create({
        sessionId,
        ...(userId ? { userId } : { guestId }),
        title: req.body.title || messages[0].content.slice(0, 42) || 'New Chat',
        messages,
        shareId: crypto.randomBytes(8).toString('hex'),
        isShared: true,
        sharedAt: new Date(),
      });
      if (userId) await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: session._id } });
    } else {
      return err(res, 404, 'Session not found');
    }

    const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0].trim();
    const base = env.PUBLIC_BASE_URL || `${proto}://${req.get('host')}`;
    if (!req.user) {
      await GuestUsage.updateOne(
        { fingerprint: guestFp },
        { $inc: { chatCount: 1 } },
        { upsert: true }
      );
    } else if (!req.user.plan || req.user.plan === 'free') {
      await User.updateOne(
        { _id: req.user.id },
        { $inc: { 'usage.chatCount': 1, ...(hasFiles ? { 'usage.mediaUploadCount': 1 } : {}) } }
      );
    }

    res.json({
      success: true,
      sessionId: session.sessionId,
      shareId: session.shareId,
      shareUrl: `${base}/api/chat/shared/${session.shareId}`,
    });
  } catch (e) {
    next(e);
  }
});

/* ===================== GET /:sessionId ===================== */
router.get('/:sessionId', optionalVerifyToken, async (req, res, next) => {
  try {
    const session = await ChatSession.findOne({ sessionId: req.params.sessionId });
    if (!session) return res.status(404).json({ message: 'Session not found', error: 'Session not found' });
    const { userId, guestId } = identity(req);
    if (!userId && !guestId) return err(res, 401, 'Unauthorized');
    if (!(await authorize(req, session))) return err(res, 403, 'Access denied');
    res.json(session);
  } catch (e) {
    next(e);
  }
});

/* ===================== POST /:sessionId/message ===================== */
router.post('/:sessionId/message', optionalVerifyToken, async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { title, message } = req.body || {};
    if (!message?.role || !message?.content) return err(res, 400, 'Invalid message format');
    const { userId, guestId } = identity(req);
    if (!userId && !guestId) return err(res, 401, 'Unauthorized');

    const existing = await ChatSession.findOne({ sessionId });
    if (existing && !(await authorize(req, existing))) return err(res, 403, 'Access denied');

    if (Array.isArray(message.attachments)) {
      for (const a of message.attachments) {
        if (typeof a?.url === 'string' && a.url.startsWith('data:')) {
          a.url = await uploadChatAttachment(a.url, sessionId);
        }
      }
    }

    const msg = {
      id: message.id,
      role: message.role,
      content: message.content,
      timestamp: message.timestamp || Date.now(),
      attachments: message.attachments,
      imageUrl: message.imageUrl,
      videoUrl: message.videoUrl,
    };

    const $set = { lastModified: Date.now() };
    if (title && (!existing || !existing.title || existing.title === 'New Chat')) {
      $set.title = title;
    }
    if (userId) $set.userId = userId;
    else $set.guestId = guestId;

    const session = await ChatSession.findOneAndUpdate(
      { sessionId },
      { $push: { messages: msg }, $set },
      { new: true, upsert: true, runValidators: true }
    );
    if (userId) await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: session._id } });
    if (msg.role === 'assistant' || msg.role === 'model') {
      void refreshSessionSummary(sessionId);
    }
    res.json(session);
  } catch (e) {
    next(e);
  }
});

/* ===================== DELETE /:sessionId/message/:messageId ===================== */
router.delete('/:sessionId/message/:messageId', optionalVerifyToken, async (req, res, next) => {
  try {
    const session = await ChatSession.findOne({ sessionId: req.params.sessionId });
    if (!session) return err(res, 404, 'Session not found');
    const { userId, guestId } = identity(req);
    if (!userId && !guestId) return err(res, 401, 'Unauthorized');
    if (!(await authorize(req, session))) return err(res, 403, 'Access denied');

    const idx = session.messages.findIndex((m) => m.id === req.params.messageId);
    if (idx === -1) return err(res, 404, 'Message not found');
    const ids = [session.messages[idx].id];
    const next_ = session.messages[idx + 1];
    if (next_ && next_.role === 'model' && next_.id) ids.push(next_.id);

    const remainingCount = Math.max(0, (session.messages?.length || 0) - ids.length);
    const summarizedCount = Number(session.summarizedCount) || 0;
    const invalidatesSummary =
      summarizedCount > 0 && (idx < summarizedCount || remainingCount <= summarizedCount);
    const updateDoc = invalidatesSummary
      ? { $pull: { messages: { id: { $in: ids } } }, $set: { summary: '', summarizedCount: 0 } }
      : { $pull: { messages: { id: { $in: ids } } } };

    await ChatSession.updateOne({ _id: session._id }, updateDoc);
    res.json({ success: true, removedCount: ids.length });
  } catch (e) {
    next(e);
  }
});

/* ===================== PATCH /:sessionId/title ===================== */
router.patch('/:sessionId/title', optionalVerifyToken, async (req, res, next) => {
  try {
    const title = String(req.body?.title || '').trim();
    if (!title) return err(res, 400, 'Title is required');
    const filter = ownerFilter(req);
    if (!filter) return err(res, 401, 'Unauthorized');
    const session = await ChatSession.findOneAndUpdate(
      { sessionId: req.params.sessionId, ...filter },
      { $set: { title, lastModified: Date.now() } },
      { new: true }
    );
    if (!session) return err(res, 404, 'Session not found or access denied');
    res.json(session);
  } catch (e) {
    next(e);
  }
});

/* ===================== PATCH /:sessionId/meta ===================== */
router.patch('/:sessionId/meta', optionalVerifyToken, async (req, res, next) => {
  try {
    const filter = ownerFilter(req);
    if (!filter) return err(res, 401, 'Unauthorized');
    const { isPinned, isLocked, isArchived, projectName, pin } = req.body || {};

    if (typeof isLocked === 'boolean') {
      if (!req.user) return err(res, 401, 'Please sign in to lock chats.');
      const u = await User.findById(req.user.id).select('+chatLockPinHash');
      if (!u?.chatLockPinHash) return err(res, 400, 'Please create your 4-digit Chat Lock PIN first.');
      if (isLocked === false) {
        if (!PIN_RE.test(String(pin ?? '').trim())) return err(res, 400, 'Enter your 4-digit PIN to unlock this chat.');
        if (!(await bcrypt.compare(String(pin).trim(), u.chatLockPinHash))) {
          return err(res, 401, 'Incorrect 4-digit PIN. Please try again.');
        }
      }
    }

    const $set = {};
    if (typeof isPinned === 'boolean') {
      $set.isPinned = isPinned;
      $set.pinnedAt = isPinned ? new Date() : null;
    }
    if (typeof isLocked === 'boolean') $set.isLocked = isLocked;
    if (typeof isArchived === 'boolean') $set.isArchived = isArchived;
    if (typeof projectName === 'string') $set.projectName = projectName.trim();
    if (!Object.keys($set).length) return err(res, 400, 'No valid metadata updates provided');

    const session = await ChatSession.findOneAndUpdate(
      { sessionId: req.params.sessionId, ...filter },
      { $set },
      { new: true }
    );
    if (!session) return err(res, 404, 'Session not found or access denied');
    res.json({ success: true, session });
  } catch (e) {
    next(e);
  }
});

/* ===================== DELETE /:sessionId ===================== */
router.delete('/:sessionId', optionalVerifyToken, async (req, res, next) => {
  try {
    const filter = ownerFilter(req);
    if (!filter) return err(res, 401, 'Unauthorized');
    const session = await ChatSession.findOne({ sessionId: req.params.sessionId, ...filter });
    if (!session) return err(res, 404, 'Session not found or access denied');
    if (session.isLocked) {
      return err(res, 403, 'This chat is locked. Unlock it with your 4-digit PIN before deleting.');
    }
    await ChatSession.deleteOne({ _id: session._id });
    if (req.user) await User.findByIdAndUpdate(req.user.id, { $pull: { chatSessions: session._id } });
    res.json({ message: 'History cleared' });
  } catch (e) {
    next(e);
  }
});

export default router;
