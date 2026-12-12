import mongoose from 'mongoose';

export const ISSUE_TYPES = [
  'General Inquiry',
  'Payment Issue',
  'Refund Request',
  'Technical Support',
  'Account Access',
  'Other',
  'AdminSupport',
];

const supportTicketSchema = new mongoose.Schema({
  email: { type: String, required: true },
  senderName: { type: String },
  issueType: { type: String, required: true, enum: ISSUE_TYPES },
  subject: { type: String },
  message: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  status: { type: String, enum: ['open', 'in_progress', 'resolved', 'closed'], default: 'open' },
  replies: [
    {
      sender: { type: String, enum: ['user', 'admin'], required: true },
      senderId: { type: mongoose.Schema.Types.ObjectId },
      message: { type: String, required: true },
      createdAt: { type: Date, default: Date.now },
    },
  ],
  updatedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now },
});

export default mongoose.models.SupportTicket || mongoose.model('SupportTicket', supportTicketSchema);

