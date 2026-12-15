import crypto from 'crypto';
import { encryptMnemonic, decryptMnemonic } from '../utils/crypto.utils';

/**
 * One-time voucher-code delivery.
 *
 * A voucher code is a bearer instrument: whoever holds it can redeem it.
 * Rules enforced here:
 *  - the reveal token is crypto-random and only its SHA-256 hash is stored;
 *  - the plaintext code is stored only AES-256-GCM encrypted (ENCRYPTION_KEY),
 *    and the ciphertext is cleared the moment it is revealed/delivered;
 *  - reveal succeeds exactly once, before expiry, with a timing-safe compare.
 */

export const REVEAL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h to finish checkout + reveal

export function newRevealToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function hashRevealToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex');
}

export function revealTokenMatches(token: string | undefined, storedHash: string | undefined): boolean {
  if (!token || !storedHash) return false;
  const a = Buffer.from(hashRevealToken(token), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function encryptVoucherCode(code: string, secretKey = process.env.ENCRYPTION_KEY || ''): string {
  return encryptMnemonic(code, secretKey);
}

export function decryptVoucherCode(encrypted: string, secretKey = process.env.ENCRYPTION_KEY || ''): string {
  return decryptMnemonic(encrypted, secretKey);
}

export interface RevealableIntent {
  status: string;
  revealTokenHash?: string;
  encryptedCode?: string;
  revealedAt?: Date;
  deliveredAt?: Date;
  expiresAt?: Date;
}

export type RevealDecision =
  | { ok: true }
  | { ok: false; reason: 'not_paid' | 'bad_token' | 'already_revealed' | 'expired' | 'no_code' };

/** Pure gate for the one-time web reveal. Caller clears encryptedCode on success. */
export function decideReveal(intent: RevealableIntent, token: string | undefined, now = new Date()): RevealDecision {
  if (intent.revealedAt || intent.deliveredAt || intent.status === 'REVEALED' || intent.status === 'DELIVERED') {
    return { ok: false, reason: 'already_revealed' };
  }
  if (intent.status !== 'PAID') return { ok: false, reason: 'not_paid' };
  if (!intent.encryptedCode) return { ok: false, reason: 'no_code' };
  if (intent.expiresAt && intent.expiresAt.getTime() < now.getTime()) return { ok: false, reason: 'expired' };
  if (!revealTokenMatches(token, intent.revealTokenHash)) return { ok: false, reason: 'bad_token' };
  return { ok: true };
}
