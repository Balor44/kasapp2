/** Admin commands that move money and therefore require the admin's PIN. */
export const ADMIN_PIN_COMMANDS = ['withdraw', 'sweep'];
export function adminCommandNeedsPin(text: string): boolean {
  const parts = String(text || '').trim().split(/\s+/);
  return parts[0]?.toLowerCase() === '/admin' && ADMIN_PIN_COMMANDS.includes((parts[1] || '').toLowerCase());
}
export const ADMIN_PIN_REQUIRED_MESSAGE =
  '🔒 *Admin PIN required.* Reply with your Kasapp PIN to confirm. Nothing has moved.';

const SECRET_KEYS = /pin|secret|seed|mnemonic|password|token|key/i;
/** Strip anything secret-shaped before an audit entry is written or logged. */
export function sanitizeAuditDetails(details: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (SECRET_KEYS.test(k)) continue;
    out[k] = typeof v === 'bigint' ? v.toString() : v;
  }
  return out;
}
