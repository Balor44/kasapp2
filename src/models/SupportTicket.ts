import mongoose, { Schema } from 'mongoose';
const S = new Schema({
  ref: { type: String, required: true, unique: true, index: true },
  userId: { type: String, index: true },
  phone: { type: String, required: true },
  message: { type: String, required: true },
  status: { type: String, enum: ['OPEN','RESOLVED'], default: 'OPEN', index: true },
  createdAt: { type: Date, default: Date.now },
  resolvedAt: { type: Date },
});
export const SupportTicketModel = mongoose.models.SupportTicket || mongoose.model('SupportTicket', S);
