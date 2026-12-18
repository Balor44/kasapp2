import cron from 'node-cron';
import { UserModel } from '../models/User';
import { OperationModel } from '../models/Operation';
import { KaspaService } from '../wallet/kaspa.service';
import { userBalanceSompi, formatBalance } from '../utils/balance';
import { hasOpenOperations } from '../services/payments';
import { notifyUser, notifyAdmin, digestText, depositMessage, track } from '../services/pilot.service';
import { raiseAlert } from '../services/alert.service';
import { checkProbeSignals } from '../services/probe.service';

/** 3. External deposit watcher: credits chain>ledger once and notifies WA+TG. Batched/rotating. */
export async function scanDeposits(limit = Number(process.env.DEPOSIT_WATCH_BATCH || 50)): Promise<number> {
  if (/^(0|false|off)$/i.test(process.env.DEPOSIT_WATCHER_ENABLED || '')) return 0;
  const users: any[] = await UserModel.find({ walletAddress: { $exists: true, $ne: '' } })
    .sort({ lastDepositCheckAt: 1 }).limit(limit);
  let credited = 0;
  for (const user of users) {
    try {
      await UserModel.updateOne({ _id: user._id }, { $set: { lastDepositCheckAt: new Date() } });
      if (await hasOpenOperations(String(user._id))) continue;
      const onChain = await KaspaService.getBalanceSompi(user.walletAddress);
      const ledgerBal = userBalanceSompi(user);
      if (onChain > ledgerBal) {
        const { ledger } = await import('../services/ledger.mongo');
        const diff = onChain - ledgerBal;
        const res = await ledger.credit(String(user._id), diff, `deposit-sync:${user.walletAddress}:${onChain}`);
        if (res !== 'DUPLICATE') {
          credited++;
          if (!user.firstFundedAt) await UserModel.updateOne({ _id: user._id }, { $set: { firstFundedAt: new Date() } });
          await track('deposit_received', user, { sompi: diff.toString() });
          const fresh: any = await UserModel.findById(user._id);
          await notifyUser(fresh || user, depositMessage(diff, formatBalance(fresh || user)));
        }
      }
    } catch { /* node hiccup: next scan retries */ }
  }
  return credited;
}

/** 5. Stuck-operation alerts. */
export async function alertStuckOperations(): Promise<number> {
  const stuck: any[] = await OperationModel.find({
    state: { $nin: ['CONFIRMED', 'FAILED', 'DELIVERED'] },
    createdAt: { $lt: Date.now() - 3600e3 },
  }).limit(20).lean();
  if (stuck.length) await raiseAlert(`${stuck.length} operation(s) stuck over 1h: ${stuck.map(o => o.key).slice(0, 5).join(', ')}`);
  return stuck.length;
}

export function initPilotJobs(): void {
  const mins = Math.max(1, Number(process.env.DEPOSIT_WATCH_INTERVAL_MINUTES || 5));
  setInterval(() => { void scanDeposits().catch(() => undefined); }, mins * 60_000).unref();
  setInterval(() => { void alertStuckOperations().catch(() => undefined); }, 3600_000).unref();
  const probeHours = Math.max(1, Number(process.env.PROBE_CHECK_HOURS || 6));
  setInterval(() => { void checkProbeSignals().catch(() => undefined); }, probeHours * 3600_000).unref();
  // 5+10. Daily digest 07:00 Africa/Lagos (server TZ permitting; cron timezone set explicitly).
  cron.schedule(process.env.ADMIN_DIGEST_CRON || '0 7 * * *', async () => {
    try { await notifyAdmin(await digestText()); } catch { /* logged by caller paths */ }
  }, { timezone: 'Africa/Lagos' } as any);
  console.log('[CRON INITIALIZED] Pilot jobs: deposit watcher, stuck alerts, daily digest.');
}
