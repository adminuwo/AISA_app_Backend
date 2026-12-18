import crypto from 'crypto';
import mongoose from 'mongoose';

const generateInvoiceNumber = () =>
  `AISA-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
    .randomBytes(4)
    .toString('hex')
    .toUpperCase()}`;

const paymentSchema = new mongoose.Schema(
  {
    invoiceNumber: { type: String, default: generateInvoiceNumber, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    planId: { type: String, required: true }, // 'plus' | 'pro' | 'voice_topup_30'
    itemType: { type: String, enum: ['plan', 'voice_topup'], default: 'plan' },
    billingCycle: { type: String, enum: ['monthly', 'yearly', 'one_time'], default: 'monthly' },
    provider: {
      type: String,
      enum: ['razorpay', 'apple_iap', 'google_play'],
      default: 'razorpay',
    },
    baseAmountPaise: { type: Number, default: 0 },
    gstPaise: { type: Number, default: 0 },
    gstPercent: { type: Number, default: 18 },
    amountPaise: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    razorpayOrderId: { type: String, required: true, unique: true, index: true },
    razorpayPaymentId: { type: String, default: undefined },
    razorpaySignature: { type: String, default: '' },
    razorpayRefundId: { type: String, default: '' },
    refundedAmountPaise: { type: Number, default: 0 },
    status: { type: String, enum: ['created', 'paid', 'failed', 'refunded'], default: 'created', index: true },
    paidAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    refundedAt: { type: Date, default: null },
    notes: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, collection: 'billing_payments' }
);

paymentSchema.index(
  { razorpayPaymentId: 1 },
  {
    unique: true,
    partialFilterExpression: { razorpayPaymentId: { $type: 'string', $gt: '' } },
  }
);
paymentSchema.index({ userId: 1, createdAt: -1 });
paymentSchema.index({ status: 1, razorpayOrderId: 1 });

export default mongoose.models.Payment || mongoose.model('Payment', paymentSchema);
