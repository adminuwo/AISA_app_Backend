import mongoose from 'mongoose';

const transactionSchema = new mongoose.Schema(
  {
    agentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Agent', required: true },
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    buyerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true },
    platformFee: { type: Number, default: 0 },
    netAmount: { type: Number, default: 0 },
    status: { type: String, enum: ['Success', 'Pending', 'Failed'], default: 'Success' },
  },
  { timestamps: true }
);

transactionSchema.index({ buyerId: 1, status: 1, createdAt: -1 });
transactionSchema.index({ agentId: 1, buyerId: 1 });

export default mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);

