import { Router } from 'express';
import PersonalTask from '../models/PersonalTask.js';
import { verifyToken } from '../middleware/auth.js';
import { isValidId } from '../utils/helpers.js';

const router = Router();
router.use(verifyToken);

const STATUSES = ['pending', 'completed', 'missed'];
const RECURRING = ['none', 'daily', 'weekly', 'monthly'];
const fail = (res, status, message) => res.status(status).json({ message, error: message });

/** Whitelist + map the app's fields (completed, priority) onto the schema. */
function pickFields(b = {}) {
  const out = {};
  if (typeof b.title === 'string' && b.title.trim()) out.title = b.title.trim();
  if (typeof b.description === 'string') out.description = b.description;
  if (typeof b.category === 'string') out.category = b.category;
  const when = b.datetime ?? b.dueDate;
  if (when !== undefined) {
    const d = new Date(when);
    if (!Number.isNaN(d.getTime())) out.datetime = d;
  }
  if (RECURRING.includes(b.recurring)) out.recurring = b.recurring;
  if (STATUSES.includes(b.status)) out.status = b.status;
  if (typeof b.completed === 'boolean') out.status = b.completed ? 'completed' : 'pending';
  if (typeof b.isUrgent === 'boolean') out.isUrgent = b.isUrgent;
  if (typeof b.priority === 'string') out.isUrgent = ['high', 'urgent'].includes(b.priority.toLowerCase());
  return out;
}

router.get('/', async (req, res) => {
  try {
    const q = { user: req.user.id };
    if (STATUSES.includes(req.query.status)) q.status = req.query.status;
    if (req.query.date) {
      const d = new Date(req.query.date);
      if (!Number.isNaN(d.getTime())) {
        const start = new Date(d);
        start.setHours(0, 0, 0, 0);
        const end = new Date(d);
        end.setHours(23, 59, 59, 999);
        q.datetime = { $gte: start, $lte: end };
      }
    }
    res.json(await PersonalTask.find(q).sort({ datetime: 1 }));
  } catch (e) {
    fail(res, 500, e.message);
  }
});

router.post('/', async (req, res) => {
  try {
    const f = pickFields(req.body);
    if (!f.title) return fail(res, 400, 'Title is required');
    if (!f.datetime) f.datetime = new Date();
    res.status(201).json(await PersonalTask.create({ ...f, user: req.user.id }));
  } catch (e) {
    fail(res, 400, e.message);
  }
});

router.put('/:id', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return fail(res, 404, 'Task not found');
    const task = await PersonalTask.findOneAndUpdate(
      { _id: req.params.id, user: req.user.id },
      { $set: pickFields(req.body) },
      { new: true }
    );
    if (!task) return fail(res, 404, 'Task not found');
    res.json(task);
  } catch (e) {
    fail(res, 400, e.message);
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return fail(res, 404, 'Task not found');
    const task = await PersonalTask.findOneAndDelete({ _id: req.params.id, user: req.user.id });
    if (!task) return fail(res, 404, 'Task not found');
    res.json({ message: 'Task deleted' });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

export default router;

