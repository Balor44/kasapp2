import { redisClient } from './userState.service';
import {
  consumeLinkCodeWithStore,
  createLinkCodeWithStore,
  LinkCodeStore,
} from '../utils/telegramLink';

/**
 * One-time codes that link a Telegram account to an existing Kasapp user.
 *
 * Flow: on WhatsApp the user sends /linktelegram and gets a code (10 minutes,
 * single use). On Telegram they send /link CODE (or open the bot with
 * /start CODE). Only the SHA-256 hash of the code is stored, in Redis, mapped
 * to the user's phone number — the same phone key the shared core uses.
 */

const redisStore: LinkCodeStore = {
  async set(key, value, ttlSeconds) {
    await redisClient.set(key, value, 'EX', ttlSeconds);
  },
  async getDel(key) {
    // ioredis supports GETDEL (Redis 6.2+); fall back to get+del on older servers.
    try {
      return await (redisClient as any).getdel(key);
    } catch {
      const value = await redisClient.get(key);
      if (value !== null) await redisClient.del(key);
      return value;
    }
  },
};

/** Creates a code for a phone number and returns it formatted for display. */
export async function createLinkCode(phone: string): Promise<string> {
  return createLinkCodeWithStore(phone, redisStore);
}

/** Consumes a code; returns the phone it was issued for, or null. See utils/telegramLink.ts. */
export async function consumeLinkCode(input: string): Promise<string | null> {
  return consumeLinkCodeWithStore(input, redisStore);
}
