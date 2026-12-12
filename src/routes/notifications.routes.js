import { Router } from 'express';
import Notification from '../models/Notification.js';
import Transaction from '../models/Transaction.js';
import { verifyToken } from '../middleware/auth.js';
import { isValidId } from '../utils/helpers.js';

const router = Router();
router.use(verifyToken);

const DAY = 24 * 60 * 60 * 1000;
const SUBSCRIPTION_DAYS = 30;

/** Lazily creates "expiring soon" notices for subscriptions ending within 48h. */
async function createExpiryNotices(userId) {
  try {
    const txs = await Transaction.find({ buyerId: userId, status: 'Success' }).populate('agentId', 'agentName');
    const now = Date.now();
    for (const tx of txs) {
      const expiry = new Date(tx.createdAt).getTime() + SUBSCRIPTION_DAYS * DAY;
      if (!(expiry > now && expiry <= now + 2 * DAY) || !tx.agentId) continue;
      const exists = await Notification.exists({
        userId,
        targetId: tx.agentId._id,
        title: 'Subscription Expiring Soon',
        createdAt: { $gt: new Date(now - 2 * DAY) },
      });
      if (!exists) {
        await Notification.create({
          userId,
          title: 'Subscription Expiring Soon',
          message: `Reminder: Your subscription for '${tx.agentId.agentName}' expires in less than 2 days.`,
          type: 'warning',
          role: 'user',
          targetId: tx.agentId._id,
        });
      }
    }
  } catch {
    /* non-fatal */
  }
}

router.get('/', async (req, res) => {
  try {
    await createExpiryNotices(req.user.id);
    const query = { userId: req.user.id };
    if (['user', 'vendor', 'admin'].includes(req.query.role)) query.role = req.query.role;
    const list = await Notification.find(query).sort({ createdAt: -1 }).limit(20);
    res.json(list);
  } catch (e) {
    res.status(500).json({ error: e.message, message: e.message });
  }
});

router.put('/:id/read', async (req, res) => {
  try {
    if (isValidId(req.params.id)) {
      await Notification.findOneAndUpdate({ _id: req.params.id, userId: req.user.id }, { isRead: true });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message, message: e.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (isValidId(req.params.id)) {
      await Notification.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message, message: e.message });
  }
});

export default router;

