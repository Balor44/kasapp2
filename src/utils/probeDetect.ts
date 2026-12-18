/**
 * Probe / money-mule ring signals over recent payout operations.
 * Detection only: this never blocks a payment. A human decides (freeze, pause).
 */
export interface ProbeOp {
  senderId: string;
  toAddress?: string;
  amountSompi: bigint;
  createdAt: number;
  senderCreatedAt?: number; // account creation time, if known
}
export interface ProbeThresholds {
  manySenders: number;      // distinct senders to one destination
  newAccountSenders: number; // distinct new accounts sending in window
  windowHours: number;
  newAccountHours: number;
}
export function readProbeThresholds(env: Record<string, string | undefined> = process.env): ProbeThresholds {
  const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    manySenders: num(env.PROBE_MANY_SENDERS_THRESHOLD, 5),
    newAccountSenders: num(env.PROBE_NEW_ACCOUNT_SENDERS_THRESHOLD, 3),
    windowHours: num(env.PROBE_WINDOW_HOURS, 24),
    newAccountHours: num(env.NEW_ACCOUNT_WINDOW_HOURS, 72),
  };
}
export interface ProbeSignal { kind: 'MANY_SENDERS_ONE_DESTINATION' | 'RAPID_NEW_ACCOUNT_OUTFLOWS'; detail: string; key: string; }

export function detectProbeSignals(ops: ProbeOp[], t: ProbeThresholds, now: number = Date.now()): ProbeSignal[] {
  const since = now - t.windowHours * 3600_000;
  const recent = ops.filter(o => o.createdAt >= since);
  const signals: ProbeSignal[] = [];

  const byDest = new Map<string, Set<string>>();
  for (const o of recent) {
    if (!o.toAddress) continue;
    if (!byDest.has(o.toAddress)) byDest.set(o.toAddress, new Set());
    byDest.get(o.toAddress)!.add(o.senderId);
  }
  for (const [dest, senders] of byDest) {
    if (senders.size >= t.manySenders) {
      signals.push({
        kind: 'MANY_SENDERS_ONE_DESTINATION',
        key: `many-senders:${dest}`,
        detail: `${senders.size} different accounts sent to ${dest} in the last ${t.windowHours}h`,
      });
    }
  }

  const newSenders = new Set<string>();
  for (const o of recent) {
    if (o.senderCreatedAt && o.createdAt - o.senderCreatedAt < t.newAccountHours * 3600_000) newSenders.add(o.senderId);
  }
  if (newSenders.size >= t.newAccountSenders) {
    signals.push({
      kind: 'RAPID_NEW_ACCOUNT_OUTFLOWS',
      key: 'rapid-new-account-outflows',
      detail: `${newSenders.size} accounts under ${t.newAccountHours}h old sent money out in the last ${t.windowHours}h`,
    });
  }
  return signals;
}

export function probeDigestSection(signals: ProbeSignal[]): string {
  if (!signals.length) return '🛡️ Probe watch: no ring signals in the last 24h.';
  return '🛡️ *Probe watch — review, nothing auto-blocked:*\n' + signals.map(s => `• ${s.detail}`).join('\n') +
    '\nAct with /admin freeze [phone] or /admin pause if it looks like a ring.';
}
