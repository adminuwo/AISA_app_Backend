import { Router } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import ChatSession from '../models/ChatSession.js';
import User from '../models/User.js';
import { env } from '../config/env.js';
import { optionalVerifyToken, verifyToken } from '../middleware/auth.js';
import {
  checkBurstLimit,
  checkChatAndMediaQuota,
  getClientIp,
  recordChatAndMediaUsage,
} from '../services/usage.service.js';
import { acquireAiSlot, releaseAiSlot } from '../services/distributedStore.service.js';
import { fetchRealtimeContext, isLikelyRealtimeFollowUp } from '../services/realtime.service.js';
import {
  buildChatMediaBlobPath,
  deleteBlobsByPaths,
  ensureAzureDelegationKey,
  isAzureBlobUploadEnabled,
  isBlobPathOwnedBy,
  resolveStorageBlobPath,
  signBlobUrlIfReady,
  uploadBufferToAzureBlob,
} from '../services/azureBlob.service.js';
import {
  buildSystemInstruction,
  extractAndSaveMemories,
  extractDocuments,
  findRelevantPastChatsContext,
  generateReply,
  hydrateSessionImagesForVision,
  postProcessReply,
  refreshSessionSummary,
  selectRelevantDocumentContext,
  selectRelevantSessionImages,
} from '../services/llm.service.js';
import { uploadChatAttachment } from '../services/avatar.service.js';
import { detectLanguage, escapeHtml } from '../utils/helpers.js';

const router = Router();

const LIST_FIELDS =
  'sessionId title lastModified userId guestId isPinned pinnedAt isLocked isArchived projectName shareId isShared createdAt updatedAt';
const err = (res, status, error) => res.status(status).json({ error, message: error });
const PIN_RE = /^\d{4}$/;
const MAX_STORED_MESSAGE_CHARS = 32_000;
const PIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const PIN_UNLOCK_GRACE_MS = 15 * 60 * 1000;
const PIN_MAX_FAILURES = 5;
const pinFailureBuckets = new Map();

function isSafeHttpOrRelativeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return true;
  if (s.startsWith('/')) return !s.startsWith('//');
  return /^https?:\/\//i.test(s);
}

function getSessionAllowedOwners(session, req = null) {
  const owners = [];
  if (session?.userId) owners.push(`user_${String(session.userId)}`);
  if (session?.guestId) owners.push(String(session.guestId));
  if (req) {
    const { userId, guestId } = identity(req);
    if (userId) owners.push(`user_${userId}`);
    if (guestId) owners.push(guestId);
  }
  return Array.from(new Set(owners.filter(Boolean)));
}

async function hasRecentPinVerification(req) {
  if (!req.user?.id) return false;
  const u = await User.findById(req.user.id).select('+chatLockPinHash +chatLockPinVerifiedAt').lean();
  if (!u?.chatLockPinHash) return true;
  const verifiedAt = u.chatLockPinVerifiedAt ? new Date(u.chatLockPinVerifiedAt).getTime() : 0;
  return verifiedAt > 0 && Date.now() - verifiedAt <= PIN_UNLOCK_GRACE_MS;
}

async function ensureUnlockedAccess(req, res, session) {
  if (!session?.isLocked) return true;
  if (await hasRecentPinVerification(req)) return true;
  res.status(403).json({
    code: 'CHAT_LOCKED',
    error: 'This chat is locked. Please verify your 4-digit PIN first.',
    message: 'This chat is locked. Please verify your 4-digit PIN first.',
  });
  return false;
}

function checkPinLockedOut(userId) {
  const key = String(userId || '');
  const entry = pinFailureBuckets.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    pinFailureBuckets.delete(key);
    return false;
  }
  return entry.count >= PIN_MAX_FAILURES;
}

function recordPinFailure(userId) {
  const key = String(userId || '');
  const now = Date.now();
  const prev = pinFailureBuckets.get(key);
  const count = prev && now <= prev.resetAt ? prev.count + 1 : 1;
  pinFailureBuckets.set(key, { count, resetAt: now + PIN_LOCKOUT_WINDOW_MS });
  if (pinFailureBuckets.size > 5000) {
    const firstKey = pinFailureBuckets.keys().next().value;
    if (firstKey) pinFailureBuckets.delete(firstKey);
  }
}

function clearPinFailure(userId) {
  pinFailureBuckets.delete(String(userId || ''));
}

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
  if (!sessionId) return { history: fallback, summary: '', sessionDocuments: [], sessionImages: [] };

  const session = await ChatSession.findOne({ sessionId }).select(
    'userId guestId messages summary summarizedCount sessionDocuments sessionImages'
  );
  if (!session || !(await authorize(req, session))) {
    return { history: fallback, summary: '', sessionDocuments: [], sessionImages: [] };
  }

  const sessionDocuments = Array.isArray(session.sessionDocuments) ? session.sessionDocuments : [];
  const sessionImages = Array.isArray(session.sessionImages) ? session.sessionImages : [];
  const dbMsgs = Array.isArray(session.messages) ? session.messages : [];
  if (dbMsgs.length === 0) {
    return { history: fallback, summary: session.summary || '', sessionDocuments, sessionImages };
  }

  // Respect client branch history if user edited/regenerated an earlier message
  if (fallback.length > 0) {
    const lastClient = String(fallback[fallback.length - 1]?.content ?? fallback[fallback.length - 1]?.text ?? '').trim();
    const lastDb = String(dbMsgs[dbMsgs.length - 1]?.content ?? '').trim();
    if (lastClient && lastDb && lastClient !== lastDb) {
      return { history: fallback, summary: '', sessionDocuments, sessionImages };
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
    sessionImages,
  };
}

const MAX_SESSION_DOCUMENTS = 5;
const MAX_SESSION_IMAGES = 5;
const PENDING_STALE_MS = 180_000;
const DUPLICATE_WINDOW_MS = 120_000;
const toMediaArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);

function normalizeChatRole(role) {
  return role === 'assistant' || role === 'model' ? 'assistant' : 'user';
}

function isDuplicateMessage(existingMessages, incoming) {
  if (!Array.isArray(existingMessages) || existingMessages.length === 0 || !incoming) return false;
  const inId = String(incoming.id || '').trim();
  if (inId && existingMessages.some((m) => String(m?.id || '').trim() === inId)) {
    return true;
  }
  const inRole = normalizeChatRole(incoming.role);
  const inContent = String(incoming.content || '').trim();
  const inTs = Number(incoming.timestamp) || Date.now();
  const last = existingMessages[existingMessages.length - 1];
  if (!last || !inContent) return false;
  if (normalizeChatRole(last.role) !== inRole) return false;
  if (String(last.content || '').trim() !== inContent) return false;
  const lastTs = Number(last.timestamp) || 0;
  return !lastTs || Math.abs(inTs - lastTs) <= DUPLICATE_WINDOW_MS;
}

function buildIncomingAttachmentsMeta(rawMeta, images, documents) {
  if (Array.isArray(rawMeta) && rawMeta.length > 0) {
    return rawMeta
      .map((item) => {
        const mimeType = String(item?.mimeType || '').trim();
        const type =
          item?.type === 'image' || mimeType.startsWith('image/') ? 'image' : 'document';
        const name = String(item?.name || '').trim() || (type === 'image' ? 'Image' : 'Document');
        return { type, name, mimeType, url: '', storagePath: '' };
      })
      .slice(0, 6);
  }
  const out = [];
  for (const img of toMediaArray(images)) {
    if (!img) continue;
    const mimeType = String(img.mimeType || 'image/jpeg').trim();
    const ext = mimeType.split('/')[1]?.split('+')[0] || 'jpg';
    const name = String(img.name || `image_${out.length + 1}.${ext}`).trim();
    out.push({ type: 'image', name, mimeType, url: '', storagePath: '' });
  }
  for (const doc of toMediaArray(documents)) {
    if (!doc) continue;
    const mimeType = String(doc.mimeType || 'application/octet-stream').trim();
    const name = String(doc.name || `document_${out.length + 1}`).trim();
    out.push({ type: 'document', name, mimeType, url: '', storagePath: '' });
  }
  return out.slice(0, 6);
}

function resolveMediaOwnerId(req) {
  const { userId, guestId } = identity(req);
  if (userId) return `user_${userId}`;
  return guestId || 'anon';
}

async function uploadIncomingMediaToAzure(req, sessionId, { images, documents }) {
  if (!sessionId || !isAzureBlobUploadEnabled()) {
    return { uploadedImages: [], uploadedDocsByName: new Map() };
  }
  const ownerId = resolveMediaOwnerId(req);
  const imgList = toMediaArray(images).filter((i) => i?.base64Data);
  const docList = toMediaArray(documents).filter((d) => d?.base64Data);

  const imgTasks = imgList.map(async (img, idx) => {
    const mimeType = String(img.mimeType || 'image/jpeg').trim() || 'image/jpeg';
    const ext = mimeType.split('/')[1]?.split('+')[0] || 'jpg';
    const name = String(img.name || `image_${idx + 1}.${ext}`).trim();
    const rawB64 = String(img.base64Data).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(rawB64, 'base64');
    const blobPath = buildChatMediaBlobPath({ ownerId, sessionId, fileName: name, mimeType });
    const res = await uploadBufferToAzureBlob({
      buffer,
      blobPath,
      contentType: mimeType,
      metadata: { sessionId, ownerId, kind: 'chat_image' },
    });
    if (!res) return null;
    return { name, mimeType, storagePath: res.storagePath, sizeBytes: res.sizeBytes, uploadedAt: Date.now() };
  });

  const docTasks = docList.map(async (doc, idx) => {
    const mimeType = String(doc.mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
    const name = String(doc.name || `document_${idx + 1}`).trim();
    const rawB64 = String(doc.base64Data).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(rawB64, 'base64');
    const blobPath = buildChatMediaBlobPath({ ownerId, sessionId, fileName: name, mimeType });
    const res = await uploadBufferToAzureBlob({
      buffer,
      blobPath,
      contentType: mimeType,
      metadata: { sessionId, ownerId, kind: 'chat_document' },
    });
    if (!res) return null;
    return { name, storagePath: res.storagePath, sizeBytes: res.sizeBytes };
  });

  const [imgRes, docRes] = await Promise.all([Promise.allSettled(imgTasks), Promise.allSettled(docTasks)]);
  const uploadedImages = imgRes
    .filter((r) => r.status === 'fulfilled' && r.value)
    .map((r) => r.value);
  const uploadedDocsByName = new Map();
  for (const r of docRes) {
    if (r.status === 'fulfilled' && r.value) {
      uploadedDocsByName.set(r.value.name, r.value);
    }
  }
  return { uploadedImages, uploadedDocsByName };
}

async function persistSessionMedia(req, sessionId, { extractedDocs = [], uploadedDocsByName = new Map(), uploadedImages = [] } = {}) {
  if (!sessionId) return;
  const storableDocs = toMediaArray(extractedDocs)
    .filter((d) => d?.extractedText)
    .map((d) => {
      const azureMeta = uploadedDocsByName.get(d.name) || {};
      return {
        name: d.name || 'document',
        mimeType: d.mimeType || '',
        extractedText: d.extractedText,
        charCount: d.extractedText.length,
        storagePath: azureMeta.storagePath || '',
        sizeBytes: azureMeta.sizeBytes || 0,
        uploadedAt: Date.now(),
      };
    });

  const storableImgs = toMediaArray(uploadedImages).filter((i) => i?.storagePath);
  if (storableDocs.length === 0 && storableImgs.length === 0) return;

  const { userId, guestId } = identity(req);
  if (!userId && !guestId) return;

  const existing = await ChatSession.findOne({ sessionId }).select(
    'userId guestId sessionDocuments sessionImages'
  );
  if (existing && !(await authorize(req, existing))) return;

  const $set = { lastModified: Date.now() };
  if (storableDocs.length > 0) {
    const prevDocs = Array.isArray(existing?.sessionDocuments) ? existing.sessionDocuments : [];
    const newNames = new Set(storableDocs.map((d) => d.name));
    $set.sessionDocuments = [...prevDocs.filter((d) => !newNames.has(d.name)), ...storableDocs].slice(
      -MAX_SESSION_DOCUMENTS
    );
  }
  if (storableImgs.length > 0) {
    const prevImgs = Array.isArray(existing?.sessionImages) ? existing.sessionImages : [];
    const newImgPaths = new Set(storableImgs.map((i) => i.storagePath));
    $set.sessionImages = [...prevImgs.filter((i) => !newImgPaths.has(i.storagePath)), ...storableImgs].slice(
      -MAX_SESSION_IMAGES
    );
  }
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

async function signSessionMediaUrls(sessionDoc) {
  if (!sessionDoc) return sessionDoc;
  const obj = typeof sessionDoc.toObject === 'function' ? sessionDoc.toObject() : { ...sessionDoc };
  const allowedOwners = getSessionAllowedOwners(obj);
  await ensureAzureDelegationKey();

  if (Array.isArray(obj.messages)) {
    obj.messages = obj.messages.map((m) => {
      if (!Array.isArray(m?.attachments) || m.attachments.length === 0) return m;
      return {
        ...m,
        attachments: m.attachments.map((a) => {
          const blobPath = resolveStorageBlobPath(a?.storagePath, a?.url);
          if (blobPath && !isBlobPathOwnedBy(blobPath, allowedOwners)) {
            return { ...a, storagePath: '', url: '' };
          }
          const signed = blobPath ? signBlobUrlIfReady(blobPath) : null;
          return signed ? { ...a, url: signed, storagePath: a.storagePath || blobPath } : a;
        }),
      };
    });
  }

  if (Array.isArray(obj.sessionImages) && obj.sessionImages.length > 0) {
    obj.sessionImages = obj.sessionImages.map((img) => {
      const blobPath = resolveStorageBlobPath(img?.storagePath, '');
      if (blobPath && !isBlobPathOwnedBy(blobPath, allowedOwners)) return { ...img, storagePath: '', url: '' };
      const signed = blobPath ? signBlobUrlIfReady(blobPath) : null;
      return signed ? { ...img, url: signed } : img;
    });
  }

  if (Array.isArray(obj.sessionDocuments) && obj.sessionDocuments.length > 0) {
    obj.sessionDocuments = obj.sessionDocuments.map((doc) => {
      const blobPath = resolveStorageBlobPath(doc?.storagePath, '');
      if (blobPath && !isBlobPathOwnedBy(blobPath, allowedOwners)) return { ...doc, storagePath: '', url: '' };
      const signed = blobPath ? signBlobUrlIfReady(blobPath) : null;
      return signed ? { ...doc, url: signed } : doc;
    });
  }

  return obj;
}

/* ============================ POST /api/chat ============================ */
router.post('/', optionalVerifyToken, async (req, res, next) => {
  let activeSessionId = '';
  let markedPending = false;
  let aiSlotKey = '';
  try {
    const b = req.body || {};
    const content = String(b.content ?? b.message ?? '').trim();
    if (!content) return err(res, 400, 'content is required');
    if (content.length > MAX_STORED_MESSAGE_CHARS) {
      return err(res, 413, 'Message content exceeds maximum allowed length.');
    }

    const slotActor = req.user?.id ? `user:${req.user.id}` : `ip:${getClientIp(req)}`;
    if (!acquireAiSlot(slotActor, 3)) {
      return err(res, 429, 'Too many simultaneous AI requests in progress. Please wait a moment.');
    }
    aiSlotKey = slotActor;

    activeSessionId = String(b.sessionId || '').trim();
    const displayContent = String(b.displayContent ?? b.content ?? b.message ?? '').trim() || content;
    const userMessageId =
      String(b.userMessageId || '').trim() ||
      `u_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const assistantMessageId =
      String(b.assistantMessageId || '').trim() ||
      `a_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const saveHistory = b.saveHistory !== false && req.user?.personalizations?.saveHistory !== false;

    const images = b.image ?? b.images;
    const documents = b.document ?? b.documents;
    const imageCount = Array.isArray(images) ? images.length : images ? 1 : 0;
    const docCount = Array.isArray(documents) ? documents.length : documents ? 1 : 0;
    const fileCount = imageCount + docCount;
    const hasFiles = fileCount > 0;
    const attachmentsMeta = buildIncomingAttachmentsMeta(b.attachmentsMeta, images, documents);

    // Enforce plan & guest limits (daily FUP, monthly uploads, max 2 files/msg, dual IP+FP guest cap)
    const quota = await checkChatAndMediaQuota(req, { imageCount, docCount });
    if (!quota.ok) {
      return res.status(quota.status).json({
        code: quota.code,
        error: quota.code,
        message: quota.message,
      });
    }

    const detectedLanguage = detectLanguage(content);
    const clientHistory = Array.isArray(b.history) ? b.history : [];
    const { userId, guestId } = identity(req);

    // Resolve prior conversation context BEFORE persisting the new user message so history doesn't duplicate it
    const sessionCtx = await resolveSessionContext(req, activeSessionId, clientHistory);

    const existingForPersist = activeSessionId
      ? await ChatSession.findOne({ sessionId: activeSessionId }).select('userId guestId title messages isLocked')
      : null;
    const existingAuthorized = existingForPersist ? await authorize(req, existingForPersist) : true;
    if (existingForPersist && existingAuthorized && !(await ensureUnlockedAccess(req, res, existingForPersist))) {
      return;
    }
    const canPersist = Boolean(activeSessionId && saveHistory && (userId || guestId) && existingAuthorized);

    if (canPersist) {
      const now = Date.now();
      const userMsgDoc = {
        id: userMessageId,
        role: 'user',
        content: displayContent,
        timestamp: now,
        ...(attachmentsMeta.length ? { attachments: attachmentsMeta } : {}),
      };
      const $set = {
        lastModified: now,
        pendingStatus: 'processing',
        pendingMessageId: assistantMessageId,
        pendingStartedAt: now,
      };
      if (!existingForPersist || !existingForPersist.title || existingForPersist.title === 'New Chat') {
        $set.title = displayContent.slice(0, 42) || 'New Chat';
      }
      if (userId) $set.userId = userId;
      else $set.guestId = guestId;

      const updateQuery = isDuplicateMessage(existingForPersist?.messages, userMsgDoc)
        ? { $set }
        : { $set, $push: { messages: userMsgDoc } };

      const persisted = await ChatSession.findOneAndUpdate(
        { sessionId: activeSessionId },
        updateQuery,
        { new: true, upsert: true, runValidators: true }
      );
      markedPending = true;
      if (userId && persisted?._id) {
        await User.findByIdAndUpdate(userId, { $addToSet: { chatSessions: persisted._id } });
      }
    }

    let [extractedDocs, mediaUploadResult, pastChatsContext, realtimeResult] = await Promise.all([
      extractDocuments(documents),
      hasFiles && activeSessionId
        ? uploadIncomingMediaToAzure(req, activeSessionId, { images, documents })
        : Promise.resolve({ uploadedImages: [], uploadedDocsByName: new Map() }),
      req.user && quota.eff?.pastChatsEnabled
        ? findRelevantPastChatsContext(req.user, activeSessionId, content)
        : Promise.resolve(''),
      fetchRealtimeContext({
        message: content,
        history: clientHistory,
        user: req.user,
        planId: quota.planId,
        ip: getClientIp(req),
        forVoice: false,
        timeoutMs: 4000,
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
      isLikelyRealtimeFollowUp(content)
    ) {
      realtimeResult = await fetchRealtimeContext({
        message: content,
        history: resolvedHistory,
        user: req.user,
        planId: quota.planId,
        ip: getClientIp(req),
        forVoice: false,
        timeoutMs: 3500,
      });
    }

    const { uploadedImages = [], uploadedDocsByName = new Map() } = mediaUploadResult || {};

    // Persist uploaded docs & images to MongoDB concurrently with OpenAI inference
    const persistMediaPromise =
      activeSessionId && (extractedDocs.length > 0 || uploadedImages.length > 0)
        ? persistSessionMedia(req, activeSessionId, {
            extractedDocs,
            uploadedDocsByName,
            uploadedImages,
          }).catch((mediaErr) => {
            console.warn('[chat.media] failed to persist session media:', mediaErr?.message || mediaErr);
          })
        : Promise.resolve();

    // Avoid duplicating a newly uploaded doc in both systemInstruction and userText
    const freshNames = new Set(extractedDocs.map((d) => d.name));
    const priorDocs = sessionDocuments.filter((d) => !freshNames.has(d.name));
    const documentContext = selectRelevantDocumentContext(priorDocs, content);

    const freshImages = toMediaArray(images).filter(
      (i) => i?.base64Data && String(i.mimeType || '').startsWith('image/')
    );
    let hydratedSessionImages = [];
    if (freshImages.length === 0 && sessionImages.length > 0) {
      const selectedSessionImgs = selectRelevantSessionImages(sessionImages, content, {
        recentHistoryLength: resolvedHistory.length,
      });
      if (selectedSessionImgs.length > 0) {
        hydratedSessionImages = await hydrateSessionImagesForVision(selectedSessionImgs);
      }
    }

    const effectiveImages = freshImages.length > 0 ? freshImages : hydratedSessionImages;

    const [reply] = await Promise.all([
      generateReply({
        content,
        history: resolvedHistory,
        images: effectiveImages,
        extractedDocs,
        systemInstruction: await buildSystemInstruction({
          language: b.language,
          detectedLanguage,
          hasFiles: hasFiles || Boolean(documentContext) || hydratedSessionImages.length > 0,
          user: req.user,
          sessionSummary,
          documentContext,
          sessionImagesMeta: hydratedSessionImages,
          pastChatsContext,
          realtimeContext: realtimeResult.contextBlock,
        }),
      }),
      persistMediaPromise,
    ]);

    const finalReply = postProcessReply(reply);
    const detectedMode = hasFiles || hydratedSessionImages.length > 0 ? 'FILE_ANALYSIS' : 'NORMAL_CHAT';

    if (canPersist) {
      try {
        const doneAt = Date.now();
        const assistantMsgDoc = {
          id: assistantMessageId,
          role: 'assistant',
          content: finalReply,
          timestamp: doneAt,
        };
        const latestSession = await ChatSession.findOne({ sessionId: activeSessionId }).select('messages');
        const currentMessages = Array.isArray(latestSession?.messages) ? latestSession.messages : [];
        const hasAssistantDup = isDuplicateMessage(currentMessages, assistantMsgDoc);

        const $setDone = {
          pendingStatus: 'idle',
          pendingMessageId: '',
          pendingStartedAt: 0,
          lastModified: doneAt,
          detectedMode,
        };

        const doneUpdate = hasAssistantDup
          ? { $set: $setDone }
          : { $set: $setDone, $push: { messages: assistantMsgDoc } };

        await ChatSession.updateOne({ sessionId: activeSessionId }, doneUpdate);
        markedPending = false;

        // Best-effort attach uploaded Azure storagePaths onto saved user message attachments in a separate update (Mongo forbids $set messages.* + $push messages in one op)
        if (uploadedImages.length > 0 || uploadedDocsByName.size > 0) {
          const userMsgIdx = currentMessages.findIndex((m) => String(m?.id || '') === userMessageId);
          if (userMsgIdx >= 0 && Array.isArray(currentMessages[userMsgIdx]?.attachments)) {
            let imgCursor = 0;
            let changed = false;
            const enriched = currentMessages[userMsgIdx].attachments.map((att) => {
              const obj = typeof att?.toObject === 'function' ? att.toObject() : { ...att };
              if (obj.storagePath) return obj;
              if (obj.type === 'image' && uploadedImages[imgCursor]?.storagePath) {
                const sp = uploadedImages[imgCursor].storagePath;
                imgCursor += 1;
                changed = true;
                return { ...obj, storagePath: sp };
              }
              const docMatch = uploadedDocsByName.get(obj.name);
              if (docMatch?.storagePath) {
                changed = true;
                return { ...obj, storagePath: docMatch.storagePath };
              }
              return obj;
            });
            if (changed) {
              await ChatSession.updateOne(
                { sessionId: activeSessionId, [`messages.${userMsgIdx}.id`]: userMessageId },
                { $set: { [`messages.${userMsgIdx}.attachments`]: enriched } }
              ).catch(() => {});
            }
          }
        }

        void refreshSessionSummary(activeSessionId);
      } catch (persistErr) {
        console.warn('[chat.persist] failed to persist completed reply:', persistErr?.message || persistErr);
      }
    }

    await recordChatAndMediaUsage(req, { fileCount }).catch((usageErr) => {
      console.warn('[chat.usage] failed to record usage:', usageErr?.message || usageErr);
    });

    if (req.user?.id && req.user.personalizations?.memoryEnabled !== false) {
      void extractAndSaveMemories(req.user.id, content);
    }

    const uploadedStoragePaths = [
      ...uploadedImages.map((i) => i.storagePath).filter(Boolean),
      ...[...uploadedDocsByName.values()].map((d) => d.storagePath).filter(Boolean),
    ];

    if (!res.headersSent && !res.writableEnded) {
      res.json({
        reply: finalReply,
        sessionId: activeSessionId || undefined,
        messageId: assistantMessageId,
        userMessageId,
        persisted: canPersist,
        detectedMode,
        language: detectedLanguage,
        ...(realtimeResult.used
          ? {
              realtime: {
                used: true,
                category: realtimeResult.category,
                sources: realtimeResult.sources,
                fetchedAt: realtimeResult.fetchedAt,
              },
            }
          : {}),
        ...(uploadedStoragePaths.length
          ? {
              uploadedMedia: {
                count: uploadedStoragePaths.length,
                storagePaths: uploadedStoragePaths,
              },
            }
          : {}),
      });
    }
  } catch (e) {
    if (markedPending && activeSessionId) {
      await ChatSession.updateOne(
        { sessionId: activeSessionId },
        { $set: { pendingStatus: 'failed', pendingMessageId: '', pendingStartedAt: 0 } }
      ).catch(() => {});
    }
    if (res.headersSent || res.writableEnded) return;
    if (e.statusCode) {
      return res.status(e.statusCode).json({ error: e.message, message: e.message, ...(e.details ? { details: e.details } : {}) });
    }
    next(e);
  } finally {
    if (aiSlotKey) releaseAiSlot(aiSlotKey);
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
    const currentPin = String(req.body?.currentPin ?? '').trim();
    if (!PIN_RE.test(pin)) return err(res, 400, 'PIN must be exactly 4 digits.');
    if (pin !== confirmPin) return err(res, 400, 'PIN and confirm PIN do not match.');

    const existingUser = await User.findById(req.user.id).select('+chatLockPinHash');
    if (!existingUser) return err(res, 404, 'User account not found.');
    if (existingUser.chatLockPinHash) {
      if (
        checkPinLockedOut(req.user.id) ||
        !checkBurstLimit(`pin_verify:user:${req.user.id}`, 6, 60_000)
      ) {
        return err(res, 429, 'Too many incorrect PIN attempts. Please wait 15 minutes and try again.');
      }
      if (!PIN_RE.test(currentPin) || !(await bcrypt.compare(currentPin, existingUser.chatLockPinHash))) {
        recordPinFailure(req.user.id);
        return err(res, 401, 'Current 4-digit PIN is required to change your Chat Lock PIN.');
      }
      clearPinFailure(req.user.id);
    }

    const hash = await bcrypt.hash(pin, await bcrypt.genSalt(10));
    await User.findByIdAndUpdate(req.user.id, { chatLockPinHash: hash, chatLockPinVerifiedAt: new Date() });
    res.json({ success: true, hasPin: true });
  } catch (e) {
    next(e);
  }
});

router.post('/lock-pin/verify', verifyToken, async (req, res, next) => {
  try {
    if (
      checkPinLockedOut(req.user.id) ||
      !checkBurstLimit(`pin_verify:user:${req.user.id}`, 6, 60_000)
    ) {
      return err(res, 429, 'Too many incorrect PIN attempts. Please wait 15 minutes and try again.');
    }
    const pin = String(req.body?.pin ?? '').trim();
    if (!PIN_RE.test(pin)) return err(res, 400, 'Please enter a valid 4-digit PIN.');
    const u = await User.findById(req.user.id).select('+chatLockPinHash');
    if (!u?.chatLockPinHash) return err(res, 400, 'No chat lock PIN has been created yet.');
    if (!(await bcrypt.compare(pin, u.chatLockPinHash))) {
      recordPinFailure(req.user.id);
      return err(res, 401, 'Incorrect 4-digit PIN. Please try again.');
    }
    clearPinFailure(req.user.id);
    await User.updateOne({ _id: req.user.id }, { $set: { chatLockPinVerifiedAt: new Date() } });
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
    if (!session || !session.isShared || session.isLocked) return err(res, 404, 'Shared chat session not found');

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
      const signedSession = await signSessionMediaUrls(session);
      return res.json({
        sessionId: signedSession.sessionId,
        shareId,
        title: signedSession.title,
        messages: signedSession.messages,
      });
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
    if (!source || !source.isShared || source.isLocked) return err(res, 404, 'Shared chat session not found');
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
      if (session.isLocked) {
        return err(res, 403, 'This chat is locked. Unlock it with your 4-digit PIN before sharing.');
      }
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
    if (!(await ensureUnlockedAccess(req, res, session))) return;
    const signed = await signSessionMediaUrls(session);
    if (
      signed.pendingStatus === 'processing' &&
      Date.now() - (Number(signed.pendingStartedAt) || 0) > PENDING_STALE_MS
    ) {
      signed.pendingStatus = 'failed';
      signed.pendingMessageId = '';
      signed.pendingStartedAt = 0;
      void ChatSession.updateOne(
        { _id: session._id, pendingStatus: 'processing' },
        { $set: { pendingStatus: 'failed', pendingMessageId: '', pendingStartedAt: 0 } }
      ).catch(() => {});
    }
    res.json(signed);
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
    if (!['user', 'assistant', 'model'].includes(String(message.role))) {
      return err(res, 400, 'Invalid message role');
    }
    const safeContent = String(message.content);
    if (safeContent.length > MAX_STORED_MESSAGE_CHARS) {
      return err(res, 413, 'Message content exceeds maximum allowed length.');
    }
    if (Array.isArray(message.attachments) && message.attachments.length > 6) {
      return err(res, 400, 'Too many attachments on message.');
    }
    const { userId, guestId } = identity(req);
    if (!userId && !guestId) return err(res, 401, 'Unauthorized');

    const existing = await ChatSession.findOne({ sessionId });
    if (existing && !(await authorize(req, existing))) return err(res, 403, 'Access denied');
    if (existing && !(await ensureUnlockedAccess(req, res, existing))) return;

    const allowedOwners = getSessionAllowedOwners(existing, req);
    let sanitizedAttachments;
    if (Array.isArray(message.attachments)) {
      const ownerId = resolveMediaOwnerId(req);
      sanitizedAttachments = [];
      for (const a of message.attachments) {
        if (!a || typeof a !== 'object') continue;
        const mimeType = String(a.mimeType || '').trim().slice(0, 120);
        const type = a.type === 'image' || mimeType.startsWith('image/') ? 'image' : 'document';
        const name = String(a.name || '').trim().slice(0, 200) || (type === 'image' ? 'Image' : 'Document');
        let nextUrl = '';
        let nextStoragePath = '';

        if (typeof a.url === 'string' && a.url.startsWith('data:')) {
          const uploaded = await uploadChatAttachment(a.url, sessionId, {
            ownerId,
            fileName: name,
          });
          nextUrl = uploaded.url || '';
          nextStoragePath = uploaded.storagePath || '';
        } else {
          const candidatePath = resolveStorageBlobPath(a.storagePath, a.url);
          if (candidatePath) {
            // SECURITY: Reject cross-tenant storagePaths/Azure URLs so attackers cannot sign or delete other users' blobs
            if (isBlobPathOwnedBy(candidatePath, allowedOwners)) {
              nextStoragePath = `${env.AZURE_STORAGE_CONTAINER_NAME}/${candidatePath}`;
              nextUrl = typeof a.url === 'string' && isSafeHttpOrRelativeUrl(a.url) ? a.url : '';
            }
          } else if (typeof a.url === 'string' && isSafeHttpOrRelativeUrl(a.url)) {
            nextUrl = a.url;
          }
        }
        sanitizedAttachments.push({ type, name, mimeType, url: nextUrl, storagePath: nextStoragePath });
      }
    }

    const msg = {
      id: message.id,
      role: message.role,
      content: safeContent,
      timestamp: message.timestamp || Date.now(),
      attachments: sanitizedAttachments,
      imageUrl: isSafeHttpOrRelativeUrl(message.imageUrl) ? message.imageUrl : undefined,
      videoUrl: isSafeHttpOrRelativeUrl(message.videoUrl) ? message.videoUrl : undefined,
    };

    if (existing && isDuplicateMessage(existing.messages, msg)) {
      return res.json(existing);
    }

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
    if (!(await ensureUnlockedAccess(req, res, session))) return;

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
        if (
          checkPinLockedOut(req.user.id) ||
          !checkBurstLimit(`pin_verify:user:${req.user.id}`, 6, 60_000)
        ) {
          return err(res, 429, 'Too many incorrect PIN attempts. Please wait 15 minutes and try again.');
        }
        if (!PIN_RE.test(String(pin ?? '').trim())) return err(res, 400, 'Enter your 4-digit PIN to unlock this chat.');
        if (!(await bcrypt.compare(String(pin).trim(), u.chatLockPinHash))) {
          recordPinFailure(req.user.id);
          return err(res, 401, 'Incorrect 4-digit PIN. Please try again.');
        }
        clearPinFailure(req.user.id);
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

    const blobPaths = [];
    for (const img of session.sessionImages || []) {
      if (img?.storagePath) blobPaths.push(img.storagePath);
    }
    for (const doc of session.sessionDocuments || []) {
      if (doc?.storagePath) blobPaths.push(doc.storagePath);
    }
    for (const msg of session.messages || []) {
      for (const att of msg?.attachments || []) {
        if (att?.storagePath || att?.url) blobPaths.push(att.storagePath || att.url);
      }
    }

    await ChatSession.deleteOne({ _id: session._id });
    if (req.user) await User.findByIdAndUpdate(req.user.id, { $pull: { chatSessions: session._id } });
    if (blobPaths.length > 0) {
      const allowedOwners = getSessionAllowedOwners(session, req);
      void deleteBlobsByPaths(blobPaths, { allowedOwners }).catch((errDel) => {
        console.warn('[chat.delete] blob cleanup warning:', errDel?.message || errDel);
      });
    }
    res.json({ message: 'History cleared' });
  } catch (e) {
    next(e);
  }
});

export default router;
