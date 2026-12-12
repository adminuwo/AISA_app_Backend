import { Router } from 'express';
import SupportTicket, { ISSUE_TYPES } from '../models/SupportTicket.js';
import { optionalVerifyToken } from '../middleware/auth.js';
import { sendSupportTicketEmail } from '../services/email.service.js';
import { normEmail } from '../utils/helpers.js';

const router = Router();

/* POST /api/support */
router.post('/', optionalVerifyToken, async (req, res) => {
  try {
    const b = req.body || {};
    const email = req.user?.email || normEmail(b.email);
    const message = String(b.message || '').trim();
    const rawType = String(b.issueType || '').trim();
    if (!email || !rawType || !message) {
      return res.status(400).json({ error: 'Missing required fields', message: 'Missing required fields' });
    }
    // The app's form may send free-form types; unknown ones are filed under "Other".
    const issueType = ISSUE_TYPES.includes(rawType) ? rawType : 'Other';
    const subject = String(b.subject || '').trim() || 'No Subject';
    const senderName = String(b.senderName || req.user?.name || 'App User').trim();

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

