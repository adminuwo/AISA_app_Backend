import { Router } from 'express';
import Feedback from '../models/Feedback.js';
import ChatSession from '../models/ChatSession.js';
import { optionalVerifyToken } from '../middleware/auth.js';
import { sendFeedbackEmail } from '../services/email.service.js';

const router = Router();

/* POST /api/feedback  — thumbs up/down on an assistant reply */
router.post('/', optionalVerifyToken, async (req, res) => {
  try {
    const b = req.body || {};
    const { sessionId, messageId, type } = b;
    if (!sessionId || !messageId || !type) {
      return res.status(400).json({ error: 'Missing required fields', message: 'Missing required fields' });
    }
    if (!['thumbs_up', 'thumbs_down'].includes(type)) {
      return res.status(400).json({ error: 'Invalid feedback type', message: 'Invalid feedback type' });
    }

    let prompt = b.prompt;
    let responseText = b.responseText;
    if ((!prompt || !responseText) && req.user && sessionId !== 'chat-local') {
      const s = await ChatSession.findOne({ sessionId, userId: req.user.id }).select('messages').lean();
      const idx = s?.messages?.findIndex((m) => m.id === messageId || String(m._id) === String(messageId)) ?? -1;
      if (idx >= 0) {
        responseText ||= s.messages[idx].content;
        for (let i = idx - 1; i >= 0; i--) {
          if (s.messages[i].role === 'user') {
            prompt ||= s.messages[i].content;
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
      categories: Array.isArray(b.categories) ? b.categories : [],
      details: b.details,
    });

    let emailSent = false;
    try {
      const r = await sendFeedbackEmail({
        type,
        userName: b.userName || req.user?.name,
        userEmail: b.userEmail || req.user?.email,
        prompt,
        responseText,
        details: b.details,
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

