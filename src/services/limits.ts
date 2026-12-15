import { kasToSompi } from "../utils/sompi";

export interface Limits {
  perTxSompi: bigint;
  perDaySompi: bigint;
}

/** Pilot-safe defaults when the env vars are unset or invalid: limits are always on. */
export const DEFAULT_MAX_SEND_KAS_PER_TX = "100";
export const DEFAULT_MAX_SEND_KAS_PER_DAY = "200";

/** Reads MAX_SEND_KAS_PER_TX / MAX_SEND_KAS_PER_DAY, falling back to the pilot defaults. */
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
