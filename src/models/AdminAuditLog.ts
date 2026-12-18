import { Schema, model } from 'mongoose';

/** Append-only trail of admin actions. Never store PINs or secrets here. */
const AdminAuditLogSchema = new Schema({
  actorPhone: { type: String, required: true, index: true },
  action: { type: String, required: true, index: true },
  targetPhone: { type: String },
  details: { type: Schema.Types.Mixed, default: {} },
  createdAt: { type: Number, default: () => Date.now(), index: true },
});

export const AdminAuditLogModel = model('AdminAuditLog', AdminAuditLogSchema);
