/** Per-user freeze: blocks money-out only. Inbound credits and balance checks keep working. */
export const FROZEN_MESSAGE =
  '🧊 *Your account is temporarily frozen* for a security review. Your balance is safe and deposits still arrive, but sending and payments are paused. Reply *support* and we will help you sort it out.';
export function isFrozen(user: any): boolean {
  return Boolean(user?.frozenAt);
}
