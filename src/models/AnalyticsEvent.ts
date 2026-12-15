import mongoose, { Schema } from 'mongoose';
const S = new Schema({
  event: { type: String, required: true, index: true },
  userId: { type: String, index: true },
  phone: { type: String },
  meta: { type: Schema.Types.Mixed, default: {} },
  createdAt: { type: Date, default: Date.now, index: true },
});
export const AnalyticsEventModel = mongoose.models.AnalyticsEvent || mongoose.model('AnalyticsEvent', S);
