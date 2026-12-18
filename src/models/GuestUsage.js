import mongoose from 'mongoose';

const guestUsageSchema = new mongoose.Schema(
  {
    fingerprint: { type: String, required: true, unique: true, index: true },
    chatCount: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Auto-expire stale guest counters after 30 days so collection stays lean
guestUsageSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export default mongoose.models.GuestUsage || mongoose.model('GuestUsage', guestUsageSchema);

