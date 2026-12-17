import mongoose from 'mongoose';

const webhookEventSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    provider: { type: String, default: 'razorpay' },
    event: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 }, // Auto-expire after 7 days
  },
  { collection: 'billing_webhook_events' }
);

export default mongoose.models.PaymentWebhookEvent ||
  mongoose.model('PaymentWebhookEvent', webhookEventSchema);
