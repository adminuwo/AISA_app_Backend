import mongoose from 'mongoose';

const messageSchema = new mongoose.Schema({
  id: String,
  role: { type: String, enum: ['user', 'model', 'assistant'], required: true },
  content: { type: String, required: true },
  timestamp: { type: Number, default: Date.now },
  attachments: [
    {
      type: { type: String, default: 'file' },
      url: String,
      name: String,
      storagePath: { type: String, default: '' },
      mimeType: { type: String, default: '' },
    },
  ],
  imageUrl: String,
  videoUrl: String,
});

const sessionDocumentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    mimeType: { type: String, default: '' },
    extractedText: { type: String, default: '' },
    charCount: { type: Number, default: 0 },
    storagePath: { type: String, default: '' },
    sizeBytes: { type: Number, default: 0 },
    uploadedAt: { type: Number, default: Date.now },
  },
  { _id: false }
);

const sessionImageSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    mimeType: { type: String, default: 'image/jpeg' },
    storagePath: { type: String, default: '' },
    sizeBytes: { type: Number, default: 0 },
    uploadedAt: { type: Number, default: Date.now },
  },
  { _id: false }
);

const chatSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    guestId: { type: String, index: true },
    title: { type: String, default: 'New Chat' },
    messages: [messageSchema],
    isPinned: { type: Boolean, default: false },
    pinnedAt: Date,
    isLocked: { type: Boolean, default: false },
    isArchived: { type: Boolean, default: false },
    projectName: { type: String, default: '' },
    shareId: { type: String, default: undefined },
    isShared: { type: Boolean, default: false },
    sharedAt: Date,
    forkedFromShareId: { type: String, index: true },
    lastModified: { type: Number, default: Date.now },
    detectedMode: { type: String, default: 'NORMAL_CHAT' },
    pendingStatus: { type: String, enum: ['idle', 'processing', 'failed'], default: 'idle' },
    pendingMessageId: { type: String, default: '' },
    pendingStartedAt: { type: Number, default: 0 },
    summary: { type: String, default: '' },
    summarizedCount: { type: Number, default: 0 },
    sessionDocuments: [sessionDocumentSchema],
    sessionImages: [sessionImageSchema],
  },
  { timestamps: true }
);

// Scalability compound indexes (eliminate COLLSCAN & in-memory sorts at scale)
chatSessionSchema.index(
  { shareId: 1 },
  { unique: true, partialFilterExpression: { shareId: { $type: 'string', $gt: '' } } }
);
chatSessionSchema.index({ userId: 1, lastModified: -1 });
chatSessionSchema.index({ guestId: 1, userId: 1, lastModified: -1 });
chatSessionSchema.index({ userId: 1, isLocked: 1, isArchived: 1, lastModified: -1 });
chatSessionSchema.index({ userId: 1, forkedFromShareId: 1 });

export default mongoose.models.ChatSession || mongoose.model('ChatSession', chatSessionSchema);

