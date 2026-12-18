import { OperationModel } from '../models/Operation';
import { UserModel } from '../models/User';
import { detectProbeSignals, probeDigestSection, readProbeThresholds, ProbeOp } from '../utils/probeDetect';
import { raiseAlert } from './alert.service';
import { log } from '../utils/logger';

/** Load recent payouts, join sender account age, run detection. Never blocks. */
export async function probeSignals(now: number = Date.now()) {
  const t = readProbeThresholds();
  const since = now - t.windowHours * 3600_000;
  const ops: any[] = await OperationModel.find({
    kind: 'PAYOUT', createdAt: { $gte: since }, state: { $ne: 'FAILED' },
    key: /^(send|billkas|vfund):/,
  }).select('params createdAt').lean();
  const senderIds = [...new Set(ops.map(o => String(o.params?.refundUserId || '')).filter(Boolean))];
  const users: any[] = senderIds.length
    ? await UserModel.find({ _id: { $in: senderIds } }).select('createdAt').lean() : [];
  const createdById = new Map(users.map(u => [String(u._id), u.createdAt ? new Date(u.createdAt).getTime() : undefined]));
  const probeOps: ProbeOp[] = ops.map(o => ({
    senderId: String(o.params?.refundUserId || ''),
    toAddress: o.params?.toAddress,
    amountSompi: BigInt(o.params?.amountSompi || '0'),
    createdAt: Number(o.createdAt),
    senderCreatedAt: createdById.get(String(o.params?.refundUserId || '')),
  })).filter(o => o.senderId);
  return detectProbeSignals(probeOps, t, now);
}

export async function probeDigestText(): Promise<string> {
  try { return probeDigestSection(await probeSignals()); }
  catch (err: any) { log.error('probe digest failed', { error: err?.message }); return '🛡️ Probe watch: check failed, see logs.'; }
}

/** Alert admins (WhatsApp numbers if configured, else structured log). No blocking. */
export async function checkProbeSignals(): Promise<number> {
  const signals = await probeSignals();
  for (const s of signals) {
    log.error(`PROBE_SIGNAL ${s.key} ${s.detail}`);
    await raiseAlert(`Probe watch: ${s.detail}. Nothing auto-blocked. Review, then /admin freeze or /admin pause if needed.`);
  }
  return signals.length;
}
