import { UserModel } from '../models/User';
import { SubscriptionModel, SubscriptionStatus } from '../models/Subscription';
import { KaspaService } from '../wallet/kaspa.service';
import { userBalanceSompi, formatBalance } from '../utils/balance';
import { kasToSompi, formatKas } from '../utils/sompi';
import { sendFromUser } from './payments';
import { engine } from './ops';
import { runWithMessage } from '../utils/requestContext';
import { isMoneyOutPaused, setMoneyOutPaused } from './killSwitch';
import { digestText, funnelCounts, funnelText } from './pilot.service';
import { logAdminAction } from './adminAudit';
import { ADMIN_PIN_REQUIRED_MESSAGE } from '../utils/adminCommands';
import { normalizePhone } from '../utils/phone';
export { adminCommandNeedsPin } from '../utils/adminCommands';



// Set this in your Railway Environment Variables to your personal E.164 number (e.g., +234...)
const ADMIN_PHONE = process.env.ADMIN_PHONE || '';
const adminNumbers = () => (process.env.ADMIN_WHATSAPP_NUMBERS || ADMIN_PHONE).split(',').map(s=>s.trim()).filter(Boolean);


export const AdminService = {
  isAdmin: (phone: string): boolean => {
    return adminNumbers().includes(phone);
  },


  processCommand: async (phone: string, text: string, opts: { pinVerified?: boolean } = {}): Promise<string> => {
    const parts = text.trim().split(' ');
    const command = parts[1]?.toLowerCase();


    // --- /admin stats ---
    if (command === 'stats') {
      const totalUsers = await UserModel.countDocuments();
      const activeSubs = await SubscriptionModel.countDocuments({ status: SubscriptionStatus.ACTIVE });
      
      const allUsers = await UserModel.find({});
      const totalUserSompi = allUsers.reduce((sum: bigint, user: any) => sum + userBalanceSompi(user), 0n);


      const adminUser = await UserModel.findOne({ phone: ADMIN_PHONE });
      const adminBalanceText = adminUser ? formatBalance(adminUser) : '0.0000';


      return (
        `📊 *Kasapp Admin Dashboard*\n\n` +
        `👥 *Total Users:* ${totalUsers}\n` +
        `🔄 *Active Auto-Renewals:* ${activeSubs}\n` +
        `💰 *Global User TVL:* ${formatKas(totalUserSompi)} KAS\n\n` +
        `🏦 *Admin Revenue Balance:* ${adminBalanceText} KAS`
      );
    }


    if (command === 'digest') return await digestText();
    if (command === 'analytics' || command === 'funnel') return funnelText(await funnelCounts());
    // --- /admin withdraw [cold_wallet_address] [amount] ---
    if (command === 'withdraw') {
      if (!opts.pinVerified) return ADMIN_PIN_REQUIRED_MESSAGE;
      const targetAddress = parts[2];
      let amountSompi: bigint;
      try { amountSompi = kasToSompi(parts[3]); } catch { return `Usage: /admin withdraw [kaspa_address] [amount]`; }
      if (!targetAddress) return `Usage: /admin withdraw [kaspa_address] [amount]`;

      const adminUser = await UserModel.findOne({ phone });
      if (!adminUser || userBalanceSompi(adminUser) < amountSompi) {
        return `❌ Insufficient admin balance. You only have ${adminUser ? formatBalance(adminUser) : '0.0000'} KAS available to withdraw.`;
      }

      // Logged payout: restores the balance only if the transfer is proven not to have left.
      const outcome = await sendFromUser(adminUser, targetAddress, formatKas(amountSompi, 8));
      await logAdminAction(phone, 'admin.withdraw', { toAddress: targetAddress, amountSompi: amountSompi.toString(), status: outcome.status });
      if (outcome.status === 'REJECTED') return `❌ *Withdrawal Failed:* ${outcome.message || outcome.reason}`;
      if (outcome.status === 'PENDING') return `⏳ Withdrawal submitted and being confirmed. It will not be sent twice.`;

      const after = await UserModel.findById(adminUser._id);
      return (
        `✅ *Revenue Safely Withdrawn!*\n\n` +
        `• *Sent:* ${formatKas(amountSompi)} KAS to cold storage\n` +
        `• *TXID:* \`${outcome.op.txids[outcome.op.txids.length - 1]}\`\n\n` +
        `🏦 *Remaining Revenue:* ${formatBalance(after || adminUser)} KAS`
      );
    }


    // --- /admin sweep [amount] : move operator hot wallet funds above the reserve to cold storage ---
    if (command === 'sweep') {
      if (!opts.pinVerified) return ADMIN_PIN_REQUIRED_MESSAGE;
      const cold = (process.env.COLD_WALLET_ADDRESS || '').trim();
      const operator = (process.env.OPERATOR_WALLET_ADDRESS || '').trim();
      if (!cold || !operator) return '❌ COLD_WALLET_ADDRESS or OPERATOR_WALLET_ADDRESS is not configured.';
      let amountSompi: bigint;
      try { amountSompi = kasToSompi(parts[2]); } catch { return 'Usage: /admin sweep [amount]'; }

      const reserve = kasToSompi(process.env.OPERATOR_MIN_RESERVE_KAS || '0');
      const balance = await KaspaService.getBalanceSompi(operator);
      if (balance - amountSompi < reserve) {
        return `❌ That would leave the hot wallet below its reserve of ${formatKas(reserve)} KAS. Balance: ${formatKas(balance)} KAS.`;
      }
      const key = `sweep:${Date.now()}`;
      const op = await engine.execute(key, 'PAYOUT', {
        fromWallet: 'operator', fromAddress: operator, toAddress: cold, amountSompi: amountSompi.toString(),
      });
      await logAdminAction(phone, 'admin.sweep', { toAddress: cold, amountSompi: amountSompi.toString(), state: op.state });
      return op.state === 'CONFIRMED'
        ? `✅ Swept ${formatKas(amountSompi)} KAS to cold storage.\nTXID: \`${op.txids[op.txids.length - 1]}\``
        : op.state === 'FAILED' ? `❌ Sweep failed: ${op.lastError}` : `⏳ Sweep submitted (${op.state}). Check again shortly.`;
    }


    // --- /admin pause | resume | status : kill switch for all money-out paths ---
    if (command === 'pause') {
      await setMoneyOutPaused(true);
      await logAdminAction(phone, 'admin.pause', {});
      return '⏸️ *Money-out paused.* Sends, bills, voucher create/redeem, merchant redeem and subscription billing are blocked. Balances and inbound credits still work. /admin resume to lift.';
    }
    if (command === 'resume') {
      await setMoneyOutPaused(false);
      await logAdminAction(phone, 'admin.resume', {});
      return '▶️ *Money-out resumed.*' + (process.env.MONEY_OUT_PAUSED ? '\n⚠️ MONEY_OUT_PAUSED is still set in the environment, so payments remain paused until it is removed and the service restarts.' : '');
    }
    if (command === 'status') {
      return `⚙️ Money-out: *${(await isMoneyOutPaused()) ? 'PAUSED ⏸️' : 'active ▶️'}*`;
    }

    // --- /admin freeze|unfreeze [phone] [reason] : per-user money-out block ---
    if (command === 'freeze' || command === 'unfreeze') {
      const target = normalizePhone(parts[2] || '');
      if (!parts[2] || !target) return `Usage: /admin ${command} [phone]${command === 'freeze' ? ' [reason]' : ''}`;
      const targetUser: any = await UserModel.findOne({ phone: target });
      if (!targetUser) return `❌ No Kasapp user found for ${target}.`;
      if (command === 'freeze') {
        const reason = parts.slice(3).join(' ').slice(0, 200) || 'security review';
        await UserModel.updateOne({ _id: targetUser._id }, { $set: { frozenAt: new Date(), frozenReason: reason, frozenBy: phone } });
        await logAdminAction(phone, 'admin.freeze', { reason }, target);
        return `🧊 *Frozen:* ${target}\nReason: ${reason}\nMoney-out blocked; deposits and balance still work. /admin unfreeze ${target} to lift.`;
      }
      await UserModel.updateOne({ _id: targetUser._id }, { $unset: { frozenAt: '', frozenReason: '', frozenBy: '' } });
      await logAdminAction(phone, 'admin.unfreeze', {}, target);
      return `✅ *Unfrozen:* ${target}. Money-out works again.`;
    }

    return `⚙️ *Admin Commands:*\n• /admin stats | digest | analytics\n• /admin pause | resume | status\n• /admin withdraw [address] [amount] (PIN required)\n• /admin sweep [amount] (PIN required)\n• /admin freeze [phone] [reason] | unfreeze [phone]`;
  }
};