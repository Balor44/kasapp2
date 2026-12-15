import { redisClient } from './userState.service';
import { moneyOutPausedByEnv } from '../utils/security';

/**
 * Kill switch for every money-out path (send, bills, voucher create/redeem,
 * merchant redeem, subscription billing). Two levers:
 *  - MONEY_OUT_PAUSED=1 in the environment (survives restarts), or
 *  - the Redis flag flipped by /admin pause | /admin resume or POST /api/admin/pause.
 * Inbound credits and balance checks keep working while paused.
 */
const KEY = 'kasapp:money_out_paused';

export async function isMoneyOutPaused(): Promise<boolean> {
  if (moneyOutPausedByEnv()) return true;
  try {
    return (await redisClient.get(KEY)) === '1';
  } catch {
    return false; // env lever still applies; Redis loss must not halt the pilot by itself
  }
}

export async function setMoneyOutPaused(paused: boolean): Promise<void> {
  if (paused) await redisClient.set(KEY, '1');
  else await redisClient.del(KEY);
}

export const MONEY_OUT_PAUSED_MESSAGE =
  '⏸️ *Payments are temporarily paused* for maintenance. Your balance is safe — please try again shortly.';
