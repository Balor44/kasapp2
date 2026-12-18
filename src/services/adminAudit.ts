import { AdminAuditLogModel } from '../models/AdminAuditLog';
import { log } from '../utils/logger';

import { sanitizeAuditDetails } from '../utils/adminCommands';
export { sanitizeAuditDetails } from '../utils/adminCommands';

/**
 * Record an admin action. Best-effort by design: the action itself is gated
 * elsewhere (admin phone + PIN where money moves); a failed audit write must
 * not silently undo it, so failures fall back to a structured log line.
 */
export async function logAdminAction(
  actorPhone: string,
  action: string,
  details: Record<string, unknown> = {},
  targetPhone?: string
): Promise<void> {
  const clean = sanitizeAuditDetails(details);
  try {
    await AdminAuditLogModel.create({ actorPhone, action, targetPhone, details: clean, createdAt: Date.now() });
  } catch (err: any) {
    log.error(`ADMIN_AUDIT_FALLBACK actor=${actorPhone} action=${action} target=${targetPhone || ''} details=${JSON.stringify(clean)} error=${err?.message || err}`);
  }
}
