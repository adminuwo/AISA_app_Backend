import mongoose from 'mongoose';
import { sendExpoPushNotifications } from '../services/push.service.js';

const notificationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    type: { type: String, enum: ['info', 'success', 'warning', 'error'], default: 'info' },
    isRead: { type: Boolean, default: false },
    role: { type: String, enum: ['user', 'vendor', 'admin'], default: 'user' },
    targetId: { type: mongoose.Schema.Types.ObjectId },
  },
  { timestamps: true }
);

notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, role: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, targetId: 1, title: 1, createdAt: -1 });

// Fire an Expo push for every new notification (fire-and-forget).
notificationSchema.post('save', function (doc) {
  void sendExpoPushNotifications([doc]);
});
notificationSchema.post('insertMany', function (docs) {
  void sendExpoPushNotifications(docs);
});

export default mongoose.models.Notification || mongoose.model('Notification', notificationSchema);

