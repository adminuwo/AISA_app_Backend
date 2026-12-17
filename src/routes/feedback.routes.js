import { Router } from 'express';
import Feedback from '../models/Feedback.js';
import ChatSession from '../models/ChatSession.js';
import { optionalVerifyToken } from '../middleware/auth.js';
import { sendFeedbackEmail } from '../services/email.service.js';
import { checkBurstLimit, getClientIp } from '../services/usage.service.js';

const router = Router();

/* POST /api/feedback  — thumbs up/down on an assistant reply */
router.post('/', optionalVerifyToken, async (req, res) => {
  try {
    const ip = getClientIp(req);
    const rateKey = req.user?.id ? `feedback:user:${req.user.id}` : `feedback:ip:${ip}`;
    if (!checkBurstLimit(rateKey, 6, 10 * 60 * 1000) || !checkBurstLimit(`feedback:ip:${ip}`, 10, 10 * 60 * 1000)) {
      return res.status(429).json({
        error: 'Too many feedback submissions. Please wait a few minutes.',
        message: 'Too many feedback submissions. Please wait a few minutes.',
      });
    }

    const b = req.body || {};
    const sessionId = String(b.sessionId || '').trim().slice(0, 120);
    const messageId = String(b.messageId || '').trim().slice(0, 120);
    const type = String(b.type || '').trim();
    if (!sessionId || !messageId || !type) {
      return res.status(400).json({ error: 'Missing required fields', message: 'Missing required fields' });
    }
    if (!['thumbs_up', 'thumbs_down'].includes(type)) {
      return res.status(400).json({ error: 'Invalid feedback type', message: 'Invalid feedback type' });
    }

    let prompt = b.prompt ? String(b.prompt).slice(0, 2000) : '';
    let responseText = b.responseText ? String(b.responseText).slice(0, 4000) : '';
    const details = b.details ? String(b.details).slice(0, 1500) : '';
    const categories = Array.isArray(b.categories)
      ? b.categories.slice(0, 10).map((c) => String(c || '').slice(0, 60)).filter(Boolean)
      : [];
    if ((!prompt || !responseText) && req.user && sessionId !== 'chat-local') {
      const s = await ChatSession.findOne({ sessionId, userId: req.user.id }).select('messages').lean();
      const idx = s?.messages?.findIndex((m) => m.id === messageId || String(m._id) === String(messageId)) ?? -1;
      if (idx >= 0) {
        responseText ||= String(s.messages[idx].content || '').slice(0, 4000);
        for (let i = idx - 1; i >= 0; i--) {
          if (s.messages[i].role === 'user') {
            prompt ||= String(s.messages[i].content || '').slice(0, 2000);
            break;
          }
        }
      }
    }

    const feedback = await Feedback.create({
      userId: req.user?.id,
      sessionId,
      messageId,
      type,
      categories,
      details,
    });

    let emailSent = false;
    try {
      const r = await sendFeedbackEmail({
        type,
        userName: String(b.userName || req.user?.name || '').slice(0, 100),
        userEmail: String(b.userEmail || req.user?.email || '').slice(0, 160),
        prompt,
        responseText,
        details,
      });
      emailSent = Boolean(r);
    } catch {
      /* non-fatal */
    }

    res.status(201).json({ message: 'Feedback submitted successfully', feedback, emailSent });
  } catch (e) {
    console.error('[feedback]', e);
    res.status(500).json({ error: 'Internal server error', message: 'Internal server error' });
  }
});

export default router;

