import crypto from 'crypto';

const WEAK_PINS = new Set([
  '0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999',
  '1234', '4321', '0123', '3210', '1212', '2121', '1122', '2211', '123456', '654321',
  '000000', '111111', '123123', '112233',
]);

/** A user PIN must be 4-6 digits and not an obvious sequence/repeat. */
export function isWeakPin(pin: string): boolean {
  if (!/^\d{4,6}$/.test(pin)) return true;
  if (WEAK_PINS.has(pin)) return true;
  if (/^(\d)\1+$/.test(pin)) return true;
  const digits = pin.split('').map(Number);
  const ascending = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const descending = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  return ascending || descending;
}

/**
 * Voucher codes are bearer instruments: only their SHA-256 hash is stored, so a
 * database/log leak does not hand out redeemable codes. Lookup accepts the hash
 * (new cards) and the plaintext code (cards issued before hashing) during the
 * transition; new cards are always written hashed.
 */
export function hashVoucherCode(code: string): string {
  return crypto.createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
}

export function voucherCodeLookup(code: string): { code: { $in: string[] } } {
  const clean = code.trim().toUpperCase();
  return { code: { $in: [hashVoucherCode(clean), clean] } };
}

/**
 * A voucher is redeemable only if it was actually funded: paid for (Paystack
 * transactionRef), funded on chain by its creator (fundingTxId), or explicitly
 * marked funded. Cards minted by offline scripts with no funding proof are not.
 */
export const FUNDED_VOUCHER = {
  $or: [
    { funded: true },
    { fundingTxId: { $exists: true, $nin: [null, ''] } },
    { transactionRef: { $exists: true, $nin: [null, ''] } },
  ],
};

/** Env kill switch: MONEY_OUT_PAUSED=1/true/yes pauses every money-out path. */
export function moneyOutPausedByEnv(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.MONEY_OUT_PAUSED || '').trim());
}

/** Crypto-random payment reference (was timestamp + 0-999, i.e. guessable). */
export function newTxRef(): string {
  return `KASAPP-${crypto.randomBytes(16).toString('hex')}`;
}

/** Commands that move money out and therefore require PIN + tx lock + rate limit. */
export const MONEY_COMMANDS = ['/send', '/voucher', '/airtime', '/data', '/electricity', '/cable', '/water', '/again'];
export function isMoneyCommand(msg: string): boolean {
  const m = msg.trim().toLowerCase();
  return MONEY_COMMANDS.some((cmd) => m === cmd || m.startsWith(cmd + ' '));
}
