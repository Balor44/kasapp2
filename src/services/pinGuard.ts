import bcrypt from 'bcrypt';
import { redisClient } from './userState.service';

/**
 * PIN verification with attempt lockout, shared by every PIN prompt
 * (money commands, seed export, PIN change, subscription activation).
 * 5 failures freeze PIN checks for 15 minutes. Counters live in Redis;
 * if Redis is unreachable we fail closed for money movement.
 */
export const PIN_MAX_FAILURES = 5;
export const PIN_LOCKOUT_SECONDS = 15 * 60;

export type PinVerdict =
  | { ok: true }
  | { ok: false; reason: 'NO_PIN' | 'BAD_PIN' | 'LOCKED' | 'UNAVAILABLE'; retryAfterSeconds?: number };

const failKey = (phone: string) => `kasapp:pin_fail:${phone}`;
const lockKey = (phone: string) => `kasapp:pin_lock:${phone}`;

export async function verifyPinWithLockout(user: any, phone: string, pin: string): Promise<PinVerdict> {
  if (!user?.pin) return { ok: false, reason: 'NO_PIN' };
  try {
    const ttl = await redisClient.ttl(lockKey(phone));
    if (ttl > 0) return { ok: false, reason: 'LOCKED', retryAfterSeconds: ttl };
  } catch {
    return { ok: false, reason: 'UNAVAILABLE' };
  }

  const match = await bcrypt.compare(String(pin || ''), user.pin);
  if (match) {
    try { await redisClient.del(failKey(phone)); } catch { /* counter expiry cleans up */ }
    return { ok: true };
  }

  try {
    const failures = await redisClient.incr(failKey(phone));
    if (failures === 1) await redisClient.expire(failKey(phone), PIN_LOCKOUT_SECONDS);
    if (failures >= PIN_MAX_FAILURES) {
      await redisClient.set(lockKey(phone), '1', 'EX', PIN_LOCKOUT_SECONDS);
      await redisClient.del(failKey(phone));
      console.warn(`[PIN] Lockout engaged for ${phone} after ${failures} failures`);
      return { ok: false, reason: 'LOCKED', retryAfterSeconds: PIN_LOCKOUT_SECONDS };
    }
  } catch {
    return { ok: false, reason: 'UNAVAILABLE' };
  }
  return { ok: false, reason: 'BAD_PIN' };
}

export function pinVerdictMessage(verdict: PinVerdict): string {
  if (verdict.ok) return '';
  switch (verdict.reason) {
    case 'NO_PIN':
      return '⚠️ *Security PIN Required*\n\nYou have not set a transaction PIN. Reply with "Set my PIN" to create one.';
    case 'LOCKED': {
      const mins = Math.max(1, Math.ceil((verdict.retryAfterSeconds || PIN_LOCKOUT_SECONDS) / 60));
      return `🔒 *PIN locked.* Too many incorrect attempts. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
    }
    case 'UNAVAILABLE':
      return '⚠️ PIN checks are temporarily unavailable. Please try again in a minute.';
    default:
      return '❌ *Incorrect Security PIN.*\n\nTransaction has been cancelled.';
  }
}

/** Per-phone rate limit for money commands. Returns false when over the limit. */
export async function moneyCommandAllowed(phone: string, limit = 10, windowSeconds = 60): Promise<boolean> {
  try {
    const key = `kasapp:money_limit:${phone}`;
    const count = await redisClient.incr(key);
    if (count === 1) await redisClient.expire(key, windowSeconds);
    return count <= limit;
  } catch {
    return false; // fail closed: no Redis, no money movement
  }
}
