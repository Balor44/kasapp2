import { kasToSompi } from "../utils/sompi";

export interface Limits {
  perTxSompi: bigint;
  perDaySompi: bigint;
}

/** Established-account defaults when env vars are unset/invalid: limits are always on. */
export const DEFAULT_MAX_SEND_KAS_PER_TX = "10000";
export const DEFAULT_MAX_SEND_KAS_PER_DAY = "25000";

/** Reads MAX_SEND_KAS_PER_TX / MAX_SEND_KAS_PER_DAY, falling back to the established defaults. */
export function readLimits(env: Record<string, string | undefined> = process.env): Limits {
  const parse = (v: string | undefined, fallback: string): bigint => {
    if (v && v.trim()) {
      try { return kasToSompi(v.trim()); } catch { /* invalid value: use the safe default */ }
    }
    return kasToSompi(fallback);
  };
  return {
    perTxSompi: parse(env.MAX_SEND_KAS_PER_TX, DEFAULT_MAX_SEND_KAS_PER_TX),
    perDaySompi: parse(env.MAX_SEND_KAS_PER_DAY, DEFAULT_MAX_SEND_KAS_PER_DAY),
  };
}

export type LimitResult = { ok: true } | { ok: false; reason: "PER_TX" | "PER_DAY"; limitSompi: bigint };

/** `sentTodaySompi` is what the user already moved out in the last 24 hours, not counting this payment. */
export function checkLimits(amountSompi: bigint, sentTodaySompi: bigint, limits: Limits): LimitResult {
  if (amountSompi > limits.perTxSompi) return { ok: false, reason: "PER_TX", limitSompi: limits.perTxSompi };
  if (sentTodaySompi + amountSompi > limits.perDaySompi) return { ok: false, reason: "PER_DAY", limitSompi: limits.perDaySompi };
  return { ok: true };
}

/** New-account cooling: lower caps for the first window after signup (probe-then-ring defence). */
export const DEFAULT_NEW_ACCOUNT_WINDOW_HOURS = 72;
export const DEFAULT_NEW_ACCOUNT_MAX_KAS_PER_TX = "2500";
export const DEFAULT_NEW_ACCOUNT_MAX_KAS_PER_DAY = "5000";

export function readNewAccountWindowHours(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.NEW_ACCOUNT_WINDOW_HOURS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_NEW_ACCOUNT_WINDOW_HOURS;
}

/**
 * Effective limits for a user. Accounts older than the window, and legacy
 * accounts with no createdAt, keep the normal limits untouched. New accounts
 * get the lower of normal and new-account caps, so env can only tighten.
 */
export function effectiveLimits(
  user: { createdAt?: Date | string | number } | null | undefined,
  env: Record<string, string | undefined> = process.env,
  now: number = Date.now()
): Limits & { newAccount: boolean; windowHours: number } {
  const normal = readLimits(env);
  const windowHours = readNewAccountWindowHours(env);
  const created = user?.createdAt ? new Date(user.createdAt).getTime() : NaN;
  const isNew = Number.isFinite(created) && now - created < windowHours * 3600_000 && now >= created;
  if (!isNew) return { ...normal, newAccount: false, windowHours };
  const parse = (v: string | undefined, fallback: string): bigint => {
    if (v && v.trim()) { try { return kasToSompi(v.trim()); } catch { /* safe default */ } }
    return kasToSompi(fallback);
  };
  const newPerTx = parse(env.NEW_ACCOUNT_MAX_KAS_PER_TX, DEFAULT_NEW_ACCOUNT_MAX_KAS_PER_TX);
  const newPerDay = parse(env.NEW_ACCOUNT_MAX_KAS_PER_DAY, DEFAULT_NEW_ACCOUNT_MAX_KAS_PER_DAY);
  return {
    perTxSompi: newPerTx < normal.perTxSompi ? newPerTx : normal.perTxSompi,
    perDaySompi: newPerDay < normal.perDaySompi ? newPerDay : normal.perDaySompi,
    newAccount: true,
    windowHours,
  };
}
