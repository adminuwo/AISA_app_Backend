import { Router } from 'express';
import User from '../models/User.js';
import { signToken } from '../utils/jwt.js';
import { generateOTP, normEmail } from '../utils/helpers.js';
import { recordDeviceAndNotify } from '../utils/deviceTracking.js';
import { sendVerificationEmail, welcomeEmail } from '../services/email.service.js';
import { checkBurstLimit } from '../services/usage.service.js';

const router = Router();

/* POST /api/email_varification  { email, code }  (path spelling kept for the app) */
router.post('/', async (req, res) => {
  try {
    const email = normEmail(req.body.email);
    const code = String(req.body.code || '').trim();
    if (!email || !code) return res.status(400).json({ msg: 'Email and code are required', error: 'Email and code are required' });

    const user = await User.findOne({ email }).select('+verificationCode');
    if (!user) return res.status(404).json({ msg: 'User not found', error: 'User not found' });

    const stored = String(user.verificationCode || '').trim();
    if (!stored || stored !== code) {
      return res.status(401).json({ msg: 'Incorrect verification code', error: 'Incorrect verification code' });
    }

    user.isVerified = true;
    user.verificationCode = undefined;
    await recordDeviceAndNotify(user, req, { isSignup: true });
    const token = signToken(user);
    void welcomeEmail(user.name, user.email).catch(() => {});
    res.status(201).json({
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
      msg: 'successfully registered',
      message: 'successfully registered',
      token,
    });
  } catch (err) {
    console.error('[email-verify]', err);
    res.status(500).json({ msg: 'Server error during verification', error: 'Server error during verification' });
  }
});

/* POST /api/email_varification/resend  { email } */
router.post('/resend', async (req, res) => {
  try {
    const email = normEmail(req.body.email);
    if (!email) return res.status(400).json({ error: 'Email is required', message: 'Email is required' });
    const allowed = checkBurstLimit(`otp_resend:${email}`, 1, 60_000);
    if (!allowed) {
      return res.status(429).json({
        code: 'OTP_RESEND_COOLDOWN',
        error: 'Please wait 60 seconds before requesting another verification email.',
        message: 'Please wait 60 seconds before requesting another verification email.',
        retryAfterSec: 60,
      });
    }
    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ error: 'User not found', message: 'User not found' });
    if (user.isVerified) return res.status(400).json({ error: 'Email already verified', message: 'Email already verified' });

    user.verificationCode = generateOTP();
    await user.save();
    await sendVerificationEmail(user.email, user.name, user.verificationCode);
    res.json({ message: 'Verification code resent successfully' });
  } catch (err) {
    console.error('[email-resend]', err);
    res.status(500).json({ error: 'Server error during resend', message: 'Server error during resend' });
  }
});

export default router;

