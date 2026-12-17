import mongoose from 'mongoose';

const knownDeviceSchema = new mongoose.Schema({
  fingerprint: { type: String, required: true },
  label: { type: String, default: 'Unknown Device' },
  ip: { type: String, default: '' },
  firstSeen: { type: Date, default: Date.now },
  lastSeen: { type: Date, default: Date.now },
  isActive: { type: Boolean, default: true },
  loggedOutAt: { type: Date },
});

const memorySchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    content: { type: String, required: true, trim: true },
    category: { type: String, default: 'general', trim: true },
    source: { type: String, enum: ['auto', 'manual'], default: 'auto' },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    appleId: { type: String, default: undefined, index: true },
    isVerified: { type: Boolean, default: false },
    emailVerifiedByProvider: { type: Boolean, default: false },
    avatar: { type: String, default: '/User.jpeg' },
    agents: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Agent' }],
    role: { type: String, default: 'user' },
    chatSessions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ChatSession' }],
    verificationCode: { type: String, select: false },
    verificationCodeExpires: { type: Date, select: false },
    verificationCodeAttempts: { type: Number, default: 0, select: false },
    isBlocked: { type: Boolean, default: false },
    resetPasswordOTP: { type: String, select: false },
    resetPasswordOTPExpires: { type: Date, select: false },
    resetPasswordOTPAttempts: { type: Number, default: 0, select: false },
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
    isVendor: { type: Boolean, default: false },
    vendorStatus: { type: String, enum: ['pending', 'approved', 'rejected', null], default: null },
    companyName: { type: String, trim: true },
    companyType: {
      type: String,
      enum: ['Startup', 'SME', 'Enterprise', 'Individual / Freelancer'],
    },
    vendorRegisteredAt: Date,
    vendorApprovedAt: Date,
    vendorRejectedAt: Date,
    rejectionReason: { type: String, trim: true },
    bio: { type: String, trim: true, default: '' },
    description: { type: String, trim: true, default: '' },
    profile: {
      settings: {
        country: { type: String, default: 'India (English)' },
        theme: { type: String, default: 'light' },
        timezone: { type: String, default: 'India (GMT+5:30)' },
        currency: { type: String, default: 'INR (₹)' },
      },
      notifications: {
        email: { type: Boolean, default: true },
        push: { type: Boolean, default: false },
      },
      stats: {
        credits: { type: String, default: 'Infinity' },
        intelligenceLevel: { type: String, default: 'Level 42' },
        securityStatus: { type: String, default: 'Shielded' },
      },
    },
    personalizations: { type: mongoose.Schema.Types.Mixed, default: {} },
    plan: { type: String, default: 'free' },
    subscription: {
      billingCycle: { type: String, enum: ['none', 'monthly', 'yearly'], default: 'none' },
      status: { type: String, enum: ['free', 'active', 'expired', 'refunded'], default: 'free' },
      startedAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
      lastOrderId: { type: String, default: '' },
      lastPaymentId: { type: String, default: '' },
    },
    usage: {
      chatCount: { type: Number, default: 0 },
      mediaUploadCount: { type: Number, default: 0 },
      dailyChatCount: { type: Number, default: 0 },
      dailyResetKey: { type: String, default: '' },
      monthlyUploadCount: { type: Number, default: 0 },
      monthlyVoiceSecondsUsed: { type: Number, default: 0 },
      monthlyResetKey: { type: String, default: '' },
      bonusVoiceSeconds: { type: Number, default: 0 },
    },
    userProfile: {
      roles: { type: [String], default: [] },
      customRole: { type: String, trim: true, default: '' },
      interests: { type: [String], default: [] },
      customInterests: { type: String, trim: true, default: '' },
      primaryGoals: { type: [String], default: [] },
      aboutUser: { type: String, trim: true, default: '' },
      onboardingCompleted: { type: Boolean, default: false },
      onboardingSnoozed: { type: Boolean, default: false },
      chatsSinceOnboardingSkip: { type: Number, default: 0 },
      profileUpdatedAt: { type: Date, default: null },
    },
    memories: { type: [memorySchema], default: [] },
    expoPushTokens: { type: [String], default: [] },
    knownDevices: [knownDeviceSchema],
    lastLogin: Date,
    passwordChangedAt: Date,
    tokenVersion: { type: Number, default: 0 },
    chatLockPinHash: { type: String, select: false },
    chatLockPinVerifiedAt: { type: Date, select: false },
  },
  { timestamps: true, minimize: false }
);

const STRIPPED = [
  'password',
  'verificationCode',
  'verificationCodeExpires',
  'verificationCodeAttempts',
  'resetPasswordOTP',
  'resetPasswordOTPExpires',
  'resetPasswordOTPAttempts',
  'resetPasswordToken',
  'resetPasswordExpires',
  'chatLockPinHash',
  'chatLockPinVerifiedAt',
  'expoPushTokens',
  'knownDevices',
];

userSchema.set('toJSON', {
  transform(_doc, ret) {
    for (const k of STRIPPED) delete ret[k];
    return ret;
  },
});

export const USER_SAFE_SELECT =
  '-password -verificationCode -verificationCodeExpires -verificationCodeAttempts -resetPasswordOTP -resetPasswordOTPExpires -resetPasswordOTPAttempts -resetPasswordToken -resetPasswordExpires -expoPushTokens -knownDevices -chatLockPinHash -chatLockPinVerifiedAt';

export const sanitizeUserObject = (obj) => {
  const o = { ...obj };
  for (const k of STRIPPED) delete o[k];
  return o;
};

export default mongoose.models.User || mongoose.model('User', userSchema);

