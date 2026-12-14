import mongoose from 'mongoose';

const messageSchema = new mongoose.Schema({
  id: String,
  role: { type: String, enum: ['user', 'model', 'assistant'], required: true },
  content: { type: String, required: true },
  timestamp: { type: Number, default: Date.now },
  attachments: [
    {
      type: { type: String, enum: ['image', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'] },
      url: String,
      name: String,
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
    shareId: { type: String, unique: true, sparse: true, index: true },
    isShared: { type: Boolean, default: false },
    sharedAt: Date,
    forkedFromShareId: { type: String, index: true },
    lastModified: { type: Number, default: Date.now },
    detectedMode: { type: String, default: 'NORMAL_CHAT' },
    summary: { type: String, default: '' },
    summarizedCount: { type: Number, default: 0 },
    sessionDocuments: [sessionDocumentSchema],
  },
  { timestamps: true }
);

export default mongoose.models.ChatSession || mongoose.model('ChatSession', chatSessionSchema);

