import { Router } from 'express';
import SupportTicket, { ISSUE_TYPES } from '../models/SupportTicket.js';
import { optionalVerifyToken } from '../middleware/auth.js';
import { sendSupportTicketEmail } from '../services/email.service.js';
import { checkBurstLimit, getClientIp } from '../services/usage.service.js';
import { normEmail } from '../utils/helpers.js';

const router = Router();

/* POST /api/support */
router.post('/', optionalVerifyToken, async (req, res) => {
  try {
    const ip = getClientIp(req);
    const rateKey = req.user?.id ? `support:user:${req.user.id}` : `support:ip:${ip}`;
    if (!checkBurstLimit(rateKey, 3, 10 * 60 * 1000) || !checkBurstLimit(`support:ip:${ip}`, 5, 10 * 60 * 1000)) {
      return res.status(429).json({
        error: 'Too many support requests. Please wait a few minutes before submitting again.',
        message: 'Too many support requests. Please wait a few minutes before submitting again.',
      });
    }

    const b = req.body || {};
    const email = req.user?.email || normEmail(b.email);
    const message = String(b.message || '').trim().slice(0, 2000);
    const rawType = String(b.issueType || '').trim().slice(0, 80);
    if (!email || !rawType || !message) {
      return res.status(400).json({ error: 'Missing required fields', message: 'Missing required fields' });
    }
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ error: 'Please provide a valid email address', message: 'Please provide a valid email address' });
    }
    // The app's form may send free-form types; unknown ones are filed under "Other".
    const issueType = ISSUE_TYPES.includes(rawType) ? rawType : 'Other';
    const subject = String(b.subject || '').trim().slice(0, 150) || 'No Subject';
    const senderName = String(b.senderName || req.user?.name || 'App User').trim().slice(0, 100);

    const ticket = await SupportTicket.create({
      email,
      senderName,
      issueType,
      subject,
      message,
      userId: req.user?.id || null,
    });

    void sendSupportTicketEmail({
      ticketId: String(ticket._id),
      name: senderName,
      email,
      issueType: rawType && rawType !== issueType ? `${issueType} (${rawType})` : issueType,
      subject,
      message,
    }).catch(() => {});

    res.status(201).json({ message: 'Support ticket created successfully', ticket });
  } catch (e) {
    console.error('[support]', e);
    res.status(500).json({ error: 'Internal Server Error', message: 'Internal Server Error' });
  }
});

export default router;

