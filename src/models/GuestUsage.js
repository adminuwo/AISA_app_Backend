import mongoose from 'mongoose';

const guestUsageSchema = new mongoose.Schema(
  {
    fingerprint: { type: String, required: true, unique: true, index: true },
    chatCount: { type: Number, default: 0 },
  },
  { timestamps: true }
);

export default mongoose.models.GuestUsage || mongoose.model('GuestUsage', guestUsageSchema);

