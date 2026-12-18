import mongoose from 'mongoose';

const personalTaskSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true },
    description: { type: String },
    category: { type: String, default: 'Personal' },
    datetime: { type: Date, required: true },
    recurring: { type: String, enum: ['none', 'daily', 'weekly', 'monthly'], default: 'none' },
    status: { type: String, enum: ['pending', 'completed', 'missed'], default: 'pending' },
    isUrgent: { type: Boolean, default: false },
  },
  { timestamps: true }
);

personalTaskSchema.index({ user: 1, datetime: 1 });
personalTaskSchema.index({ user: 1, status: 1, datetime: 1 });

// The mobile app reads `id`, `completed` and `priority`.
personalTaskSchema.set('toJSON', {
  transform(_doc, ret) {
    ret.id = String(ret._id);
    ret.completed = ret.status === 'completed';
    ret.priority = ret.isUrgent ? 'high' : 'normal';
    return ret;
  },
});

export default mongoose.models.PersonalTask || mongoose.model('PersonalTask', personalTaskSchema);

