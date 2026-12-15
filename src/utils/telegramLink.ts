import crypto from 'crypto';

/**
 * Pure one-time link-code logic (see services/telegramLink.service.ts for the
 * Redis-backed store). Kept I/O-free so it is unit tested without Redis.
 */

export interface LinkCodeStore {
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Atomically reads and deletes; returns null when missing/expired/already used. */
  getDel(key: string): Promise<string | null>;
}

export const LINK_CODE_TTL_SECONDS = 600;

// Unambiguous alphabet: no 0/O, 1/I/L.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

export function generateLinkCode(randomBytes: (n: number) => Buffer = crypto.randomBytes): string {
  const bytes = randomBytes(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return code;
}

/** "abcd-efgh" / "ABCD EFGH" -> "ABCDEFGH". Returns null when it cannot be a code. */
export function normalizeLinkCode(input: string): string | null {
  const cleaned = input.trim().toUpperCase().replace(/[\s-]/g, '');
  if (cleaned.length !== CODE_LENGTH) return null;
  for (const ch of cleaned) {
    if (!ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

export function formatLinkCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function linkCodeStoreKey(code: string): string {
  const hash = crypto.createHash('sha256').update(code).digest('hex');
  return `kasapp:tglink:${hash}`;
}

/** Creates a code for a phone number and returns it formatted for display. */
export async function createLinkCodeWithStore(phone: string, store: LinkCodeStore): Promise<string> {
  const code = generateLinkCode();
  await store.set(linkCodeStoreKey(code), phone, LINK_CODE_TTL_SECONDS);
  return formatLinkCode(code);
}

/**
 * Consumes a code. Returns the phone number it was issued for, or null when the
 * code is malformed, expired or already used. A code is burned on first use,
 * even if linking then fails a conflict check — the user just requests a new one.
 */
export async function consumeLinkCodeWithStore(input: string, store: LinkCodeStore): Promise<string | null> {
  const code = normalizeLinkCode(input);
  if (!code) return null;
  return store.getDel(linkCodeStoreKey(code));
}
