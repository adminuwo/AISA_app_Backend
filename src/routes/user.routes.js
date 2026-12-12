import { Router } from 'express';
import User, { USER_SAFE_SELECT } from '../models/User.js';
import ChatSession from '../models/ChatSession.js';
import Notification from '../models/Notification.js';
import Reminder from '../models/Reminder.js';
import PersonalTask from '../models/PersonalTask.js';
import { verifyToken } from '../middleware/auth.js';
import { storeUserAvatar } from '../services/avatar.service.js';
import { sendAccountDeletedEmail } from '../services/email.service.js';
import { normEmail } from '../utils/helpers.js';

const router = Router();
router.use(verifyToken);

const COMPANY_TYPES = ['Startup', 'SME', 'Enterprise', 'Individual / Freelancer'];
const msg = (res, status, m) => res.status(status).json({ msg: m, error: m, message: m });

/* GET /profile (and GET /) */
const getProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(USER_SAFE_SELECT);
    if (!user) return msg(res, 404, 'User not found');
    res.json(user);
  } catch {
    msg(res, 500, 'Something went wrong');
  }
};
router.get('/profile', getProfile);
router.get('/', getProfile);

/* PUT /profile */
router.put('/profile', async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return msg(res, 404, 'User not found');
    const b = req.body || {};

    if (b.name && String(b.name).trim()) user.name = String(b.name).trim();
    if (b.email && String(b.email).trim()) {
      const email = normEmail(b.email);
      if (email !== user.email) {
        if (!/^\S+@\S+\.\S+$/.test(email)) return msg(res, 400, 'Please enter a valid email address');
        if (await User.exists({ email, _id: { $ne: user._id } })) return msg(res, 400, 'Email is already in use');
        user.email = email;
      }
    }
    if (b.avatar !== undefined) user.avatar = b.avatar;
    if (b.bio !== undefined) user.bio = b.bio;
    if (b.description !== undefined) user.description = b.description;
    if (b.companyName) user.companyName = b.companyName;
    if (b.companyType && COMPANY_TYPES.includes(b.companyType)) user.companyType = b.companyType;
    if (b.settings && typeof b.settings === 'object') {
      for (const k of ['country', 'theme', 'timezone', 'currency']) {
        if (b.settings[k] !== undefined) user.set(`profile.settings.${k}`, b.settings[k]);
      }
    }
    if (b.notifications && typeof b.notifications === 'object') {
      for (const k of ['email', 'push']) {
        if (typeof b.notifications[k] === 'boolean') user.set(`profile.notifications.${k}`, b.notifications[k]);
      }
    }
    await user.save();
    res.json(await User.findById(user._id).select(USER_SAFE_SELECT));
  } catch (err) {
    console.error('[user.profile.put]', err);
    msg(res, 500, 'Something went wrong');
  }
});

/* POST /avatar  { imageBase64 } */
router.post('/avatar', async (req, res) => {
  try {
    const { imageBase64 } = req.body || {};
    if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required', message: 'imageBase64 is required' });
    const avatar = await storeUserAvatar(imageBase64, req.user.id);
    const user = await User.findByIdAndUpdate(req.user.id, { avatar }, { new: true }).select(USER_SAFE_SELECT);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    res.json({ avatar, user });
  } catch (err) {
    console.error('[user.avatar]', err);
    res.status(500).json({ error: 'Failed to upload profile photo', message: 'Failed to upload profile photo' });
  }
});

/* DELETE /me */
router.delete('/me', async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    await Promise.all([
      ChatSession.deleteMany({ userId: user._id }),
      Notification.deleteMany({ userId: user._id }),
      Reminder.deleteMany({ userId: user._id }),
      PersonalTask.deleteMany({ user: user._id }),
    ]);
    await User.findByIdAndDelete(user._id);
    void sendAccountDeletedEmail(user.email, user.name).catch(() => {});
    res.json({ message: 'Account deleted successfully' });
  } catch (err) {
    console.error('[user.delete]', err);
    res.status(500).json({ error: 'Failed to delete account', message: 'Failed to delete account' });
  }
});

/* PUT /personalizations  { personalizations } */
router.put('/personalizations', async (req, res) => {
  try {
    const incoming = req.body?.personalizations;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'personalizations object is required', message: 'personalizations object is required' });
    }
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    user.personalizations = { ...(user.personalizations || {}), ...incoming };
    user.markModified('personalizations');
    await user.save();
    res.json({ success: true, personalizations: user.personalizations });
  } catch (err) {
    console.error('[user.personalizations]', err);
    res.status(500).json({ error: 'Failed to sync settings', message: 'Failed to sync settings' });
  }
});

/* POST /personalizations/reset */
router.post('/personalizations/reset', async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { personalizations: {} });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

/* DELETE /notifications */
router.delete('/notifications', async (req, res) => {
  try {
    await Notification.deleteMany({ userId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

/* POST /push-token  { token } */
router.post('/push-token', async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token) return res.status(400).json({ error: 'Push token is required', message: 'Push token is required' });
    await User.findByIdAndUpdate(req.user.id, { $addToSet: { expoPushTokens: token } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

/* DELETE /push-token  { token } */
router.delete('/push-token', async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (token) await User.findByIdAndUpdate(req.user.id, { $pull: { expoPushTokens: token } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message, message: err.message });
  }
});

export default router;

