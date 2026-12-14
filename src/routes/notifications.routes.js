import { Router } from 'express';
import Notification from '../models/Notification.js';
import Transaction from '../models/Transaction.js';
import Agent from '../models/Agent.js';
import { connectMarketplaceDB, isMarketplaceDbReady } from '../config/db.js';
import { verifyToken } from '../middleware/auth.js';
import { isValidId } from '../utils/helpers.js';

const router = Router();
router.use(verifyToken);

const DAY = 24 * 60 * 60 * 1000;
const SUBSCRIPTION_DAYS = 30;

/** Lazily creates "expiring soon" notices for subscriptions ending within 48h. */
async function createExpiryNotices(userId) {
  try {
    const txs = await Transaction.find({ buyerId: userId, status: 'Success' }).lean();
    const agentIds = [...new Set(txs.map((t) => t.agentId).filter(Boolean).map(String))];
    if (!agentIds.length) return;
    if (!isMarketplaceDbReady()) await connectMarketplaceDB();
    const agents = await Agent.find({ _id: { $in: agentIds } }).select('agentName').lean();
    const agentNameById = new Map(agents.map((a) => [String(a._id), a.agentName]));

    const now = Date.now();
    for (const tx of txs) {
      const agentId = tx.agentId ? String(tx.agentId) : null;
      const agentName = agentId ? agentNameById.get(agentId) : null;
      const expiry = new Date(tx.createdAt).getTime() + SUBSCRIPTION_DAYS * DAY;
      if (!(expiry > now && expiry <= now + 2 * DAY) || !agentId || !agentName) continue;
      const exists = await Notification.exists({
        userId,
        targetId: tx.agentId,
        title: 'Subscription Expiring Soon',
        createdAt: { $gt: new Date(now - 2 * DAY) },
      });
      if (!exists) {
        await Notification.create({
          userId,
          title: 'Subscription Expiring Soon',
          message: `Reminder: Your subscription for '${agentName}' expires in less than 2 days.`,
          type: 'warning',
          role: 'user',
          targetId: tx.agentId,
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

