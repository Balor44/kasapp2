import type { UserRole } from '../models/User';

/**
 * Pure helpers for the user <-> merchant role toggle, shared by WhatsApp and
 * Telegram through ChatbotService. Role is additive (merchant keeps every user
 * feature, same wallet/balance/PIN), so switching moves no money and needs no
 * PIN — but it does need an explicit YES confirm step against accidental taps.
 */

export function resolveRoleTarget(
  command: string,
  currentRole: UserRole | undefined
): UserRole | null {
  const head = command.trim().toLowerCase().split(/\s+/)[0];
  if (head === '/merchant') return 'merchant';
  if (head === '/user') return 'user';
  if (head === '/switchrole') return currentRole === 'merchant' ? 'user' : 'merchant';
  return null;
}

export type RoleConfirmReply = 'yes' | 'no' | 'other';

export function parseRoleConfirmReply(text: string): RoleConfirmReply {
  const normalized = text.trim().toLowerCase();
  if (['yes', 'y', 'confirm', 'switch'].includes(normalized)) return 'yes';
  if (['no', 'n', 'cancel', 'stop', 'exit', 'quit'].includes(normalized)) return 'no';
  return 'other';
}

export function roleConfirmPrompt(target: UserRole): string {
  if (target === 'merchant') {
    return (
      '🏪 *Switch to Merchant?*\n\n' +
      'Same wallet, balance and PIN — merchant mode only adds payment requests ' +
      '(send *charge 5000* to request ₦5,000 from a buyer). You can switch back anytime with */user*.\n\n' +
      'Reply *YES* to confirm, or *NO* to cancel.'
    );
  }
  return (
    '👤 *Switch back to User?*\n\n' +
    'Same wallet, balance and PIN. You will no longer be able to create new payment requests ' +
    'until you switch back with */merchant*.\n\n' +
    '⚠️ Any pending payment requests you already created stay payable until they expire — ' +
    'buyers who pay them will still credit your wallet.\n\n' +
    'Reply *YES* to confirm, or *NO* to cancel.'
  );
}

export function roleSwitchSuccess(target: UserRole): string {
  if (target === 'merchant') {
    return '🏪 Merchant mode is on. Send *charge 5000* to request ₦5,000 from a buyer. Send */user* anytime to switch back.';
  }
  return (
    '👤 You are back to a user account. Pending payment requests stay payable until they expire. ' +
    'Send */merchant* anytime to switch back.'
  );
}

export function roleAlreadyMessage(role: UserRole): string {
  return role === 'merchant'
    ? '🏪 You are already a merchant. Send *charge 5000* to request payment, or */user* to switch back.'
    : '👤 You are already on a user account. Send */merchant* to switch to merchant mode.';
}

export function settingsMessage(role: UserRole | undefined): string {
  const current = role === 'merchant' ? '🏪 Merchant' : '👤 User';
  const other = role === 'merchant' ? '*/user* — switch back to a user account' : '*/merchant* — switch to merchant mode (payment requests)';
  return (
    `⚙️ *Settings*\n\nAccount type: *${current}*\n\n` +
    `${other}\n*/switchrole* — switch account type\n*/setpin* — set or change your PIN\n*export* — backup recovery phrase`
  );
}
