import mongoose from 'mongoose';

const feedbackSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  sessionId: { type: String, required: true },
  messageId: { type: String, required: true },
  type: { type: String, enum: ['thumbs_up', 'thumbs_down'], required: true },
  categories: [String],
  details: String,
  rating: Number,
  timestamp: { type: Date, default: Date.now },
});

export default mongoose.models.Feedback || mongoose.model('Feedback', feedbackSchema);

