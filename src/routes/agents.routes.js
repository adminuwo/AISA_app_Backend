import { Router } from 'express';
import Agent from '../models/Agent.js';
import User, { sanitizeUserObject, USER_SAFE_SELECT } from '../models/User.js';
import Transaction from '../models/Transaction.js';
import Notification from '../models/Notification.js';
import { verifyToken } from '../middleware/auth.js';
import { normalizeAgents, normalizeAgentWithSas } from '../services/agent.service.js';
import { escapeRegex, isValidId } from '../utils/helpers.js';

const router = Router();
const err = (res, status, error, extra = {}) => res.status(status).json({ error, message: error, ...extra });

const ADMIN_EMAILS = [process.env.ADMIN_EMAIL, ...(process.env.ADMIN_EMAILS || '').split(',')]
  .map((e) => e?.trim().toLowerCase())
  .filter(Boolean);
const isAdmin = (user) => user?.role === 'admin' || ADMIN_EMAILS.includes(String(user?.email || '').toLowerCase());
const isAgentPubliclyVisible = (agent) => {
  if (!agent || agent.isDeleted) return false;
  if (agent.visibility === 'private') return false;
  const review = String(agent.reviewStatus || '').trim().toLowerCase();
  if (review && review !== 'approved') return false;
  return true;
};
const canAccessAgent = (agent, user) => {
  if (!agent || agent.isDeleted) return false;
  if (isAgentPubliclyVisible(agent)) return true;
  if (!user) return false;
  return isAdmin(user) || (agent.owner && String(agent.owner) === String(user.id));
};

const OUR_PRODUCTS =
  /aieducation|ai education|ai ads|ai legal|uwo connect|aisa|aischool|ai school|ai-ap-s|ai-legal|uwo-connect/i;

/** Public marketplace filter: not deleted, public, live/active/upcoming and approved. */
function buildAgentFilter({ category, search, featured, ourProducts, tm } = {}) {
  const and = [
    {
      $or: [
        { status: { $exists: false } },
        { status: null },
        { status: '' },
        { status: /^\s*(live|active|published|upcoming)\s*$/i },
      ],
    },
    {
      $or: [
        { reviewStatus: { $exists: false } },
        { reviewStatus: null },
        { reviewStatus: '' },
        { reviewStatus: /^\s*approved\s*$/i },
      ],
    },
  ];
  const filter = { isDeleted: { $ne: true }, visibility: { $ne: 'private' } };

  if (featured === 'true') filter.featured = true;

  const cat = String(category || '').trim();
  if (cat && cat.toLowerCase() !== 'all') {
    if (cat.toLowerCase() === 'upcoming') {
      and.push({ $or: [{ category: /^upcoming$/i }, { status: /^upcoming$/i }] });
    } else {
      and.push({ category: new RegExp(`^${escapeRegex(cat)}$`, 'i') });
      and.push({ status: { $not: /^upcoming$/i } });
    }
  }

  const q = String(search || '').trim();
  if (q) {
    const re = new RegExp(escapeRegex(q), 'i');
    and.push({
      $or: [
        { agentName: re },
        { slug: new RegExp(escapeRegex(q.toLowerCase().replace(/[^a-z0-9]/g, '')), 'i') },
        { description: re },
        { category: re },
      ],
    });
  }

  if (ourProducts === 'true' || tm === 'true') {
    and.push({ $or: [{ agentName: OUR_PRODUCTS }, { slug: OUR_PRODUCTS }] });
    and.push({ agentName: { $not: /ai\s*sales|aibase|aibiz/i } });
  }

  filter.$and = and;
  return filter;
}

const parseLimit = (v) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 0;
};
const SORT = { createdAt: -1, _id: -1 };

/* GET /api/agents */
router.get('/', async (req, res, next) => {
  try {
    const limit = parseLimit(req.query.limit);
    let q = Agent.find(buildAgentFilter({ featured: req.query.featured })).sort(SORT).maxTimeMS(8000);
    if (limit) q = q.limit(limit);
    const agents = await q.lean();
    res.json(await normalizeAgents(agents));
  } catch (e) {
    err(res, 500, 'Failed to load agents', { details: e.message });
  }
});

/* GET /api/agents/marketplace */
router.get('/marketplace', async (req, res) => {
  try {
    const all = req.query.all === 'true';
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = all ? parseLimit(req.query.limit) || 200 : Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 100);
    const filter = buildAgentFilter(req.query);

    const [total, agents] = await Promise.all([
      Agent.countDocuments(filter).maxTimeMS(8000),
      Agent.find(filter)
        .sort(SORT)
        .skip(all ? 0 : (page - 1) * limit)
        .limit(limit)
        .maxTimeMS(8000)
        .lean(),
    ]);
    const hasMore = all ? false : page * limit < total;
    res.json({
      agents: await normalizeAgents(agents),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1, hasMore },
      total,
      count: agents.length,
      hasMore,
      source: 'mongodb',
    });
  } catch (e) {
    err(res, 500, 'Failed to load marketplace agents', { details: e.message });
  }
});

/* GET /api/agents/me */
router.get('/me', verifyToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('agents').lean();
    if (!user) return err(res, 404, 'User Not Found');
    const ids = (user.agents || []).filter(Boolean);
    if (!ids.length) return res.json([]);
    const agents = await Agent.find({ _id: { $in: ids }, isDeleted: { $ne: true } }).lean();
    res.json(await normalizeAgents(agents));
  } catch {
    err(res, 500, 'Server error');
  }
});

/* POST /api/agents/get_my_agents */
router.post('/get_my_agents', verifyToken, async (req, res) => {
  try {
    const requested = req.body?.userId;
    if (requested && String(requested) !== req.user.id && !isAdmin(req.user)) return err(res, 403, 'Access denied');
    const targetId = requested || req.user.id;
    if (!isValidId(targetId)) return err(res, 400, 'Invalid user id');

    const user = await User.findById(targetId).select(USER_SAFE_SELECT).lean();
    if (!user) return err(res, 404, 'User Not Found');
    const ids = (user.agents || []).map(String);
    const found = await Agent.find({ _id: { $in: ids }, isDeleted: { $ne: true } }).lean();
    const byId = new Map(found.map((a) => [String(a._id), a]));
    const agents = await normalizeAgents(ids.map((id) => byId.get(id)).filter(Boolean));
    res.json({ ...user, agents });
  } catch (e) {
    err(res, 500, 'Failed to fetch user agents', { details: e.message });
  }
});

/* POST /api/agents/buy/:id */
router.post('/buy/:id', verifyToken, async (req, res) => {
  try {
    const userId = req.body?.userId && isAdmin(req.user) ? req.body.userId : req.user.id;
    if (req.body?.userId && String(req.body.userId) !== req.user.id && !isAdmin(req.user)) {
      return err(res, 403, 'Access denied: cannot subscribe another user');
    }
    if (!isValidId(userId) || !isValidId(req.params.id)) return err(res, 400, 'Invalid user or agent id');

    const [user, agent] = await Promise.all([
      User.findById(userId),
      Agent.findOne({ _id: req.params.id, isDeleted: { $ne: true } }),
    ]);
    if (!user) return err(res, 404, 'User Not Found');
    if (!agent || !canAccessAgent(agent, req.user)) return err(res, 404, 'Agent not found');

    const cleanUser = () => sanitizeUserObject(user.toObject());
    if (user.agents.some((a) => String(a) === String(agent._id))) {
      return res.json({ message: 'Agent already owned', alreadyOwned: true, user: cleanUser(), agent: await normalizeAgentWithSas(agent) });
    }

    user.agents.addToSet(agent._id);
    await user.save();

    if (agent.owner) {
      const amount = 0;
      await Transaction.create({
        agentId: agent._id,
        vendorId: agent.owner,
        buyerId: user._id,
        amount,
        platformFee: amount * 0.5,
        netAmount: amount - amount * 0.5,
        status: 'Success',
      });
      await Notification.create({
        userId: user._id,
        title: 'Subscription Active',
        message: `Subscription Active: You have successfully subscribed to '${agent.agentName}'. Enjoy your new AI tool!`,
        type: 'success',
        role: 'user',
        targetId: agent._id,
      });
      await Notification.create({
        userId: agent.owner,
        title: 'New Subscriber',
        message: `New Subscriber: A user has subscribed to '${agent.agentName}'.`,
        type: 'success',
        role: 'vendor',
        targetId: agent._id,
      });
    }

    res.json({ message: 'Agent added successfully', alreadyOwned: false, user: cleanUser(), agent: await normalizeAgentWithSas(agent) });
  } catch (e) {
    console.error('[agents.buy]', e);
    err(res, 500, 'Server error');
  }
});

/* GET /api/agents/:id/details (auth) */
router.get('/:id/details', verifyToken, async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return err(res, 404, 'Agent not found');
    const agent = await Agent.findOne({ _id: req.params.id, isDeleted: { $ne: true } }).lean();
    if (!agent || !canAccessAgent(agent, req.user)) return err(res, 404, 'Agent not found');

    const isOwnerOrAdmin = isAdmin(req.user) || (agent.owner && String(agent.owner) === String(req.user.id));
    const totalUsers = isOwnerOrAdmin
      ? (await Transaction.distinct('buyerId', { agentId: agent._id })).length
      : 0;
    res.json({
      agent: await normalizeAgentWithSas(agent),
      usage: {
        totalUsers,
        planBreakdown: [
          { name: 'Free', users: 0 },
          { name: 'Basic', users: 0 },
          { name: 'Pro', users: 0 },
        ],
        recentActivity: [],
      },
    });
  } catch {
    err(res, 500, 'Failed to fetch agent details');
  }
});

/* GET /api/agents/:id (public) */
router.get('/:id', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return err(res, 404, 'Agent not found');
    const agent = await Agent.findOne({ _id: req.params.id, isDeleted: { $ne: true } }).lean();
    if (!agent || !isAgentPubliclyVisible(agent)) return err(res, 404, 'Agent not found');
    res.json(await normalizeAgentWithSas(agent));
  } catch {
    err(res, 404, 'Agent not found');
  }
});

export default router;

