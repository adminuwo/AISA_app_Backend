import { Router } from 'express';
import Reminder from '../models/Reminder.js';
import { verifyToken } from '../middleware/auth.js';
import { isValidId } from '../utils/helpers.js';

const router = Router();
router.use(verifyToken);

const INTENTS = ['reminder_with_alarm', 'reminder_notification_only', 'alarm_only', 'task_only'];
const STATUSES = ['pending', 'completed', 'cancelled'];
const fail = (res, status, error) => res.status(status).json({ success: false, error, message: error });

/** Whitelist + map the app's field names (remindAt/dueDate/completed) onto the schema. */
function pickFields(b = {}) {
  const out = {};
  if (typeof b.title === 'string' && b.title.trim()) out.title = b.title.trim();
  const when = b.datetime ?? b.remindAt ?? b.dueDate;
  if (when !== undefined) {
    const d = new Date(when);
    if (!Number.isNaN(d.getTime())) out.datetime = d;
  }
  for (const k of ['notification', 'alarm', 'voice']) if (typeof b[k] === 'boolean') out[k] = b[k];
  if (typeof b.voiceMessage === 'string') out.voiceMessage = b.voiceMessage;
  if (INTENTS.includes(b.intent)) out.intent = b.intent;
  if (STATUSES.includes(b.status)) out.status = b.status;
  if (typeof b.completed === 'boolean' || typeof b.isCompleted === 'boolean') {
    out.status = b.completed ?? b.isCompleted ? 'completed' : 'pending';
  }
  return out;
}

router.post('/', async (req, res) => {
  try {
    const f = pickFields(req.body);
    if (!f.title) return fail(res, 400, 'Title is required');
    // The app creates quick reminders from just a title; default to one hour from now.
    if (!f.datetime) f.datetime = new Date(Date.now() + 60 * 60 * 1000);
    const reminder = await Reminder.create({ ...f, userId: req.user.id });
    res.status(201).json({ success: true, reminder, message: 'Reminder created successfully' });
  } catch (e) {
    console.error('[reminders.create]', e);
    fail(res, 500, 'Failed to create reminder');
  }
});

router.get('/upcoming', async (req, res) => {
  try {
    const now = new Date();
    const reminders = await Reminder.find({
      userId: req.user.id,
      status: 'pending',
      datetime: { $gte: now, $lte: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
    }).sort({ datetime: 1 });
    res.json({ success: true, reminders });
  } catch {
    fail(res, 500, 'Failed to fetch upcoming reminders');
  }
});

router.get('/', async (req, res) => {
  try {
    const q = { userId: req.user.id };
    if (STATUSES.includes(req.query.status)) q.status = req.query.status;
    const reminders = await Reminder.find(q).sort({ datetime: 1 }).limit(100);
    res.json({ success: true, reminders });
  } catch {
    fail(res, 500, 'Failed to fetch reminders');
  }
});

router.put('/:id', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return fail(res, 404, 'Reminder not found');
    const reminder = await Reminder.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { $set: pickFields(req.body) },
      { new: true, runValidators: true }
    );
    if (!reminder) return fail(res, 404, 'Reminder not found');
    res.json({ success: true, reminder, message: 'Reminder updated successfully' });
  } catch {
    fail(res, 500, 'Failed to update reminder');
  }
});

router.patch('/:id/complete', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return fail(res, 404, 'Reminder not found');
    const reminder = await Reminder.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { status: 'completed' },
      { new: true }
    );
    if (!reminder) return fail(res, 404, 'Reminder not found');
    res.json({ success: true, reminder, message: 'Reminder marked as completed' });
  } catch {
    fail(res, 500, 'Failed to complete reminder');
  }
});

router.delete('/:id', async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return fail(res, 404, 'Reminder not found');
    const r = await Reminder.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!r) return fail(res, 404, 'Reminder not found');
    res.json({ success: true, message: 'Reminder deleted successfully' });
  } catch {
    fail(res, 500, 'Failed to delete reminder');
  }
});

export default router;

