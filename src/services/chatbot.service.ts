import bcrypt from 'bcrypt';
import { UserModel } from '../models/User';
import { RechargeCardModel } from '../models/RechargeCard';
import { KaspaService } from '../wallet/kaspa.service';
import { BillPayService } from './billpay.service';
import { nairaToKAS } from '../utils/price';
import { normalizePhone } from '../utils/phone';
import { normalizeVoucherCode } from '../utils/voucherCode';
import { handleRecurringMenu } from '../controllers/subscription.controller';
import { getUserState, saveUserState } from './userState.service';
import { sendWhatsAppNotification } from './whatsapp.service';
import { decryptMnemonic } from '../utils/crypto.utils';
import { VaultService } from '../wallet/vault.service';
import { getOperatorSeed } from '../utils/operator';
import { kasToSompi, formatKas } from '../utils/sompi';
import { formatBalance, userBalanceSompi } from '../utils/balance';
import { sendFromUser, payBillFromUser, hasOpenOperations } from './payments';
import { redeemOnChain, createVoucher } from './vouchers';
import { provisionUser } from './user.service';
import { verifyPinWithLockout, pinVerdictMessage, moneyCommandAllowed } from './pinGuard';
import { isWeakPin, isMoneyCommand } from '../utils/security';
import { AdminService, adminCommandNeedsPin } from './admin.service';
import { acquireLock, releaseLock } from '../utils/lock';
import { redisClient } from './userState.service';
import { createLinkCode } from './telegramLink.service';
import { parseRoleConfirmReply, resolveRoleTarget, roleAlreadyMessage, roleConfirmPrompt, roleSwitchSuccess, settingsMessage } from '../utils/roleToggle';
import { helpText, naturalAlias } from '../utils/menu';
import { isDotkName, resolveDotkName, dotkNamesForAddress } from './dotk.service';
import { KnsService } from './kns.service';
import { confirmationSummary, historyFor, recentRecipients, onboardingChecklist, ensureReferralCode, claimReferral, referralConfig, createSupportTicket, statusLookup, merchantSales, track, markFirstTx, notifyUser } from './pilot.service';


// Settles a utility purchase in real KAS as a chain of logged operations (see services/payments.ts):
// the user's KAS moves to the operator wallet, the bill is paid under a stable provider reference, and
// KAS goes back on chain only if the provider PROVES failure. A timeout is never treated as a failure.
async function settleBillWithKas(
  user: any,
  requiredKAS: number,
  bill: Record<string, any>,
  successMessage: string
): Promise<string> {
  const outcome = await payBillFromUser(user, requiredKAS, bill);
  if (outcome.status === 'DONE') { await markFirstTx(user); await track('bill_completed', user, { kind: bill.kind, amountNaira: bill.amountNaira }); return `${successMessage}\n💳 *Deducted:* ${requiredKAS.toFixed(4)} KAS`; }
  if (outcome.status === 'PENDING') {
    return `⏳ *Payment in progress.* We are confirming it with the provider. You will not be charged twice, and if it fails your KAS is returned automatically.`;
  }
  if (outcome.reason === 'INSUFFICIENT') return `You're a little short on balance for that. You'd need ${requiredKAS.toFixed(4)} KAS.`;
  return `❌ *Payment failed.* ${outcome.message || ''}`.trim();
}


/** Resolve a .k (dotk, incl. subnames) or .kas (KNS) recipient. Null = fail closed. */
export async function resolveNameRecipient(target: string): Promise<{ display: string; address: string; parentAddress?: string } | null> {
  if (isDotkName(target)) return await resolveDotkName(target);
  if (/^[a-z0-9][a-z0-9-]*\.kas$/i.test(target.trim())) {
    const address = await KnsService.resolveDomain(target);
    return address ? { display: target.trim().toLowerCase(), address } : null;
  }
  return null;
}
export function isNameRecipient(target: string): boolean {
  return isDotkName(target) || /^[a-z0-9][a-z0-9-]*\.kas$/i.test(String(target || '').trim());
}

export const ChatbotService = {
  /**
   * `pinVerified` is server-side only: callers that already checked the PIN
   * (WhatsApp AWAITING_PIN handler) pass it so the money command executes.
   * Direct user messages never carry it, so money commands always prompt.
   */
  async processIncomingMessage(fromPhone: string, rawMessageText: string, opts: { pinVerified?: boolean; expectedResolvedAddress?: string } = {}): Promise<string> {
    try {
      return await this.parse(fromPhone, rawMessageText, opts);
    } catch (error) {
      console.error(`[Chatbot Error] Processing message for ${fromPhone}:`, error);
      return "An unexpected error occurred. Type *help* to see what I can do.";
    }
  },


  parse: async (phone: string, message: string, opts: { pinVerified?: boolean; expectedResolvedAddress?: string } = {}): Promise<string> => {
    const rawMsg = message.trim();
    const msg = rawMsg.toLowerCase();
    const senderPhone = normalizePhone(phone);


    const rawDigits = senderPhone.replace('+', '');
    const localFormat = rawDigits.startsWith('234') ? '0' + rawDigits.slice(3) : rawDigits;
    const internationalFormat = '+' + rawDigits;


    let user = await UserModel.findOne({
      phone: { $in: [phone, senderPhone, rawDigits, localFormat, internationalFormat] }
    });


    if (user && user.phone !== internationalFormat) {
      user.phone = internationalFormat;
      await user.save();
    }


    // 🛡️ LEDGER SYNC FIX: Reconcile MongoDB with the Kaspa Mainnet
    // We only sync on financial commands to save RPC calls
    if (user && user.walletAddress) {
      const isFinancialCommand = ['/send', '/voucher', '/airtime', '/data', '/electricity', '/cable', '/water', '/auto'].some(cmd => msg.startsWith(cmd));
     
      if (isFinancialCommand) {
        try {
          // Credit-only sync: external deposits (chain > ledger) are credited once.
          // The ledger is NEVER overwritten downwards/upwards wholesale — debited
          // funds committed to bills/vouchers must not resurrect from a chain read.
          if (!(await hasOpenOperations(String(user._id)))) {
            const onChainSompi = await KaspaService.getBalanceSompi(user.walletAddress);
            const ledgerSompi = userBalanceSompi(user);
            if (onChainSompi > ledgerSompi) {
              const { ledger } = await import('./ledger.mongo');
              await ledger.credit(String(user._id), onChainSompi - ledgerSompi, `deposit-sync:${user.walletAddress}:${onChainSompi}`);
              user = (await UserModel.findById(user._id)) || user;
              console.log(`[Ledger Sync] Credited external deposit for ${user.phone}; balance ${formatKas(userBalanceSompi(user))} KAS`);
            }
          }
        } catch (syncError) {
          console.warn(`[Ledger Sync] Failed to sync ${user.phone} with mainnet. Falling back to DB ledger.`);
        }
      }
    }


    const userState = await getUserState(senderPhone);
    if (user) { void UserModel.updateOne({ _id: user._id }, { $set: { lastActiveAt: new Date() } }).catch(() => undefined); }
    if (userState.step === 'AWAITING_SUPPORT' && user) {
      userState.step = ''; await saveUserState(senderPhone, userState);
      if (msg === 'cancel') return 'Support request cancelled.';
      const ref = await createSupportTicket(user, rawMsg);
      return `🆘 *Support request received*\nReference: *${ref}*\nWe will reply here. Check anytime with *status ${ref}*.`;
    }

    // Role toggle confirmation (shared WhatsApp/Telegram). No money moves, so
    // no PIN — just an explicit YES against accidental taps.
    if (userState.step === 'AWAITING_ROLE_CONFIRM' && userState.pendingRole) {
      const target = userState.pendingRole;
      const reply = parseRoleConfirmReply(rawMsg);
      if (reply === 'other') {
        return `Please reply *YES* to switch to ${target === 'merchant' ? '🏪 Merchant' : '👤 User'}, or *NO* to cancel.`;
      }
      userState.step = '';
      delete userState.pendingRole;
      await saveUserState(senderPhone, userState);
      if (reply === 'no') return '🚫 Role switch cancelled. Nothing changed.';
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      await UserModel.updateOne({ _id: user._id }, { $set: { role: target } });
      return roleSwitchSuccess(target);
    }

    // Role toggle + settings (shared core, both channels).
    if (['/merchant', '/user', '/switchrole'].includes(msg)) {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const target = resolveRoleTarget(msg, user.role)!;
      if ((user.role || 'user') === target) return roleAlreadyMessage(target);
      userState.step = 'AWAITING_ROLE_CONFIRM';
      userState.pendingRole = target;
      await saveUserState(senderPhone, userState);
      return roleConfirmPrompt(target);
    }
    if (msg === '/settings' || msg === 'settings') {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      return settingsMessage(user.role);
    }

    // Pending money command awaiting PIN (channels that route text straight here;
    // WhatsApp intercepts AWAITING_PIN first and calls back with pinVerified).
    if (userState.step === 'AWAITING_PIN' && (userState as any).intent === 'COMMAND' && (userState as any).command) {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const verdict = await verifyPinWithLockout(user, senderPhone, rawMsg);
      const command = (userState as any).command as string;
      const expectedResolvedAddress = (userState as any).resolvedRecipientAddress as string | undefined;
      userState.step = '';
      delete (userState as any).command;
      delete (userState as any).intent;
      delete (userState as any).resolvedRecipientAddress;
      await saveUserState(senderPhone, userState);
      if (!verdict.ok) return pinVerdictMessage(verdict);
      const lockToken = await acquireLock(redisClient as any, `kasapp:tx_lock:${senderPhone}`, 180_000);
      if (!lockToken) return '⏳ Processing in progress... Please wait a few seconds before trying again.';
      try {
        return await ChatbotService.parse(phone, command, { pinVerified: true, expectedResolvedAddress });
      } finally {
        await releaseLock(redisClient as any, `kasapp:tx_lock:${senderPhone}`, lockToken);
      }
    }

    // Admin money movement awaiting PIN: same lockout as user money commands.
    // The PIN itself is never stored or logged; only the pending command is.
    if (userState.step === 'AWAITING_ADMIN_PIN' && (userState as any).pendingAdminCommand) {
      const pending = (userState as any).pendingAdminCommand as string;
      userState.step = '';
      delete (userState as any).pendingAdminCommand;
      await saveUserState(senderPhone, userState);
      if (!AdminService.isAdmin(senderPhone)) return "Sorry, I didn't quite catch that. Type *help* to see everything I can do.";
      if (msg === 'cancel') return '🚫 Admin action cancelled. Nothing moved.';
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const verdict = await verifyPinWithLockout(user, senderPhone, rawMsg);
      if (!verdict.ok) return pinVerdictMessage(verdict);
      return await AdminService.processCommand(senderPhone, pending, { pinVerified: true });
    }

    // Admin commands (pause/resume/sweep/stats), admin phone only.
    // Withdraw/sweep additionally require the admin's PIN (phone alone is not enough).
    if (msg.startsWith('/admin')) {
      if (!AdminService.isAdmin(senderPhone)) return "Sorry, I didn't quite catch that. Type *help* to see everything I can do.";
      if (adminCommandNeedsPin(rawMsg)) {
        if (!user?.pin) return '⚠️ *Security PIN Required*\n\nSet a Kasapp PIN first (reply with "Set my PIN"), then retry. Admin money movement is blocked without one.';
        userState.step = 'AWAITING_ADMIN_PIN';
        (userState as any).pendingAdminCommand = rawMsg;
        await saveUserState(senderPhone, userState);
        const what = rawMsg.trim().split(/\s+/)[1]?.toLowerCase();
        return `🔒 *Confirm admin ${what}*\n\nReply with your Kasapp PIN to confirm, or *cancel*. Nothing moves until the PIN checks out.`;
      }
      return await AdminService.processCommand(senderPhone, rawMsg);
    }


    if (msg === '/auto' || msg === 'auto' || msg === '/recurring' || msg === 'recurring' || msg === 'subscriptions') {
      userState.step = 'SUB_MENU';
      await saveUserState(senderPhone, userState);
    }


    const isSubStep = userState.step && (
      userState.step.startsWith('SUB_') ||
      userState.step.startsWith('SELECT_') ||
      userState.step.startsWith('INPUT_') ||
      userState.step.startsWith('CONFIRM_')
    );


    if (isSubStep) {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const reply = await handleRecurringMenu(senderPhone, rawMsg, userState);
      await saveUserState(senderPhone, userState);
      return reply;
    }


    if (userState.step === 'AWAITING_EXPORT_PIN') {
      if (!user || !user.pin) {
        userState.step = '';
        await saveUserState(senderPhone, userState);
        return 'Session expired or security PIN not set.';
      }


      const verdict = await verifyPinWithLockout(user, senderPhone, rawMsg);
      if (!verdict.ok) {
        userState.step = '';
        await saveUserState(senderPhone, userState);
        return pinVerdictMessage(verdict);
      }


      try {
        const rawMnemonic = decryptMnemonic(user.mnemonic, process.env.ENCRYPTION_KEY || '');
       
        userState.step = '';
        await saveUserState(senderPhone, userState);


        return [
          `🔑 *SECRET RECOVERY PHRASE* 🔑\n`,
          `\`\`\``,
          `${rawMnemonic}`,
          `\`\`\`\n`,
          `⚠️ *CRITICAL SECURITY NOTICE:*`,
          `• Never share these words with anyone.`,
          `• Anyone with this phrase controls your entire KAS balance.`,
          `• Write it down on paper and delete this chat message!`
        ].join('\n');
      } catch (err: any) {
        console.error('[DECRYPT_ERROR]', err.message);
        userState.step = '';
        await saveUserState(senderPhone, userState);
        return '❌ *Decryption Failed:* System encryption key missing or corrupted key format.';
      }
    }


    if (!rawMsg.startsWith('/')) {
      const setpinMatch = rawMsg.match(/^setpin\s+(\d{4,6})(?:\s+(\d{4,6}))?$/i);
      if (setpinMatch) return await ChatbotService.parse(phone, `/setpin ${setpinMatch[1]}${setpinMatch[2] ? ' ' + setpinMatch[2] : ''}`);
      const statusMatch = rawMsg.match(/^status\s+(\S+)$/i);
      if (statusMatch) return await ChatbotService.parse(phone, `/status ${statusMatch[1]}`);
      const againMatch = rawMsg.match(/^again\s+(\d+)\s+(\d+(?:\.\d+)?)$/i);
      if (againMatch) return await ChatbotService.parse(phone, `/again ${againMatch[1]} ${againMatch[2]}`);
      const alias = naturalAlias(rawMsg);
      if (alias?.kind === 'command' && alias.command !== 'subscriptions') {
        return await ChatbotService.parse(phone, alias.command);
      }
      if (alias?.kind === 'prompt') return alias.text;
      if (alias?.kind === 'submenu') return helpText(alias.menu === 'main' ? 'main' : alias.menu);
      if (['balance', 'bal', 'check balance', 'my balance', 'wallet'].includes(msg)) {
        return await ChatbotService.parse(phone, '/balance');
      }
      if (msg.startsWith('help ') || msg.startsWith('menu ')) {
        const topic = msg.split(' ')[1];
        return await ChatbotService.parse(phone, `/help ${topic}`);
      }
      if (['history','transactions','recent'].includes(msg)) return await ChatbotService.parse(phone, '/history');
      if (['receive','deposit','my address','address'].includes(msg)) return await ChatbotService.parse(phone, '/receive');
      if (['support','help me','agent'].includes(msg)) return await ChatbotService.parse(phone, '/support');
      if (['checklist','onboarding','get started'].includes(msg)) return await ChatbotService.parse(phone, '/checklist');
      if (['referral','invite','refer'].includes(msg)) return await ChatbotService.parse(phone, '/referral');
      if (['sales','my sales'].includes(msg)) return await ChatbotService.parse(phone, '/sales');
      if (['help', 'commands', 'menu'].includes(msg)) {
        return await ChatbotService.parse(phone, '/help');
      }
      if (['export', 'export seed', 'backup', 'show seed'].includes(msg)) {
        return await ChatbotService.parse(phone, '/export');
      }


      const airtimeRegex = /^(?:buy\s+)?airtime\s+(mtn|airtel|glo|9mobile)\s+(\+?\d{10,14})\s+(\d+)$/i;
      const airtimeMatch = rawMsg.match(airtimeRegex);
      if (airtimeMatch) {
        const [, network, targetPhone, amount] = airtimeMatch;
        return await ChatbotService.parse(phone, `/airtime ${network.toUpperCase()} ${targetPhone} ${amount}`);
      }


      const dataRegex = /^(?:buy\s+)?data\s+(mtn|airtel|glo|9mobile)\s+(\+?\d{10,14})\s+(\d+)$/i;
      const dataMatch = rawMsg.match(dataRegex);
      if (dataMatch) {
        const [, network, targetPhone, amount] = dataMatch;
        return await ChatbotService.parse(phone, `/data ${network.toUpperCase()} ${targetPhone} ${amount}`);
      }


      const airtimeToKasRegex = /^(?:convert\s+)?airtime\s+(?:to\s+kas\s+)?(mtn|airtel|glo|9mobile)\s+(\d+)$/i;
      const airtimeToKasMatch = rawMsg.match(airtimeToKasRegex);
      if (airtimeToKasMatch) {
        const [, network, amount] = airtimeToKasMatch;
        return await ChatbotService.parse(phone, `/convert ${network.toUpperCase()} ${amount}`);
      }


      const sendRegex = /^(?:send|transfer)\s+([a-zA-Z0-9:+.-]+)\s+(\d+(?:\.\d+)?)$/i;
      const sendMatch = rawMsg.match(sendRegex);
      if (sendMatch) {
        const [, recipient, amount] = sendMatch;
        return await ChatbotService.parse(phone, `/send ${recipient} ${amount}`);
      }


      const sendAltRegex = /^(?:send|transfer)\s+(\d+(?:\.\d+)?)\s*(?:kas)?\s*(?:to)?\s*([a-zA-Z0-9:+.-]+)$/i;
      const sendAltMatch = rawMsg.match(sendAltRegex);
      if (sendAltMatch) {
        const [, amount, recipient] = sendAltMatch;
        return await ChatbotService.parse(phone, `/send ${recipient} ${amount}`);
      }


      const createVoucherRegex = /^(?:create\s+)?voucher\s+(\d+(?:\.\d+)?)$/i;
      const createVoucherMatch = rawMsg.match(createVoucherRegex);
      if (createVoucherMatch) {
        const [, amount] = createVoucherMatch;
        return await ChatbotService.parse(phone, `/voucher ${amount}`);
      }


      const redeemRegex = /^(?:redeem|claim)\s+.*?(KASP-[a-zA-Z0-9-]+)/i;
      const redeemMatch = rawMsg.match(redeemRegex);
      if (redeemMatch) {
        const [, code] = redeemMatch;
        const cleanCode = code.replace(/[*_~]/g, '');
        return await ChatbotService.parse(phone, `/redeem ${cleanCode}`);
      }


      const elecRegex = /^(?:pay\s+)?electricity\s+(ikedc|ekedc|aedc|kedco|phed|ibedc|eedc|kaedco|jed|bedc|yedc)\s+(\d+)\s+(\d+)$/i;
      const elecMatch = rawMsg.match(elecRegex);
      if (elecMatch) {
        const [, provider, meter, amount] = elecMatch;
        return await ChatbotService.parse(phone, `/electricity ${provider.toUpperCase()} ${meter} ${amount}`);
      }


      const cableRegex = /^(?:pay\s+)?cable\s+(dstv|gotv|startimes|showmax)\s+(\d+)\s+(\d+)$/i;
      const cableMatch = rawMsg.match(cableRegex);
      if (cableMatch) {
        const [, provider, smartcard, amount] = cableMatch;
        return await ChatbotService.parse(phone, `/cable ${provider.toUpperCase()} ${smartcard} ${amount}`);
      }


      const waterRegex = /^(?:pay\s+)?water\s+([a-zA-Z]+)\s+(\d+)\s+(\d+)$/i;
      const waterMatch = rawMsg.match(waterRegex);
      if (waterMatch) {
        const [, provider, account, amount] = waterMatch;
        return await ChatbotService.parse(phone, `/water ${provider.toUpperCase()} ${account} ${amount}`);
      }
    }


    const joinMatch = rawMsg.match(/^(?:hi|hello|start|join)\s+(KAS-[A-Z0-9]{6})$/i);
    if (msg === 'hi' || msg === 'hello' || msg === 'start' || joinMatch) {
      if (user) {
        if (joinMatch) return await claimReferral(user, joinMatch[1]);
        return "Hey, welcome back! 👋\nYou've got " + formatBalance(user) + ' KAS sitting in your wallet.\n\n' + onboardingChecklist(user);
      }
      user = (await provisionUser(internationalFormat)) || (await UserModel.findOne({ phone: internationalFormat }));
      if (!user) return 'Something went wrong setting up your wallet. Please try again.';
      const address = user.walletAddress;
      await track('signup', user);
      const refNote = joinMatch ? '\n\n' + (await claimReferral(user, joinMatch[1])) : '';
      return "Welcome to Kasapp! 🎉 I just set up a wallet for you.\n\nYour address:\n" + address + refNote + "\n\n" + onboardingChecklist(user);
    }


    // ==========================================
    // 🛡️ RE-WIRED: ON-CHAIN BALANCE CHECK
    // ==========================================
    // One-time code to link Telegram to this same wallet (see docs/TELEGRAM.md).
    if (msg === '/linktelegram') {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const code = await createLinkCode(senderPhone);
      const botUsername = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
      const botLine = botUsername ? `\n\nOpen the bot: https://t.me/${botUsername}` : '';
      return `🔗 *Link Telegram*\n\nYour one-time code: *${code}*\n\nOn Telegram, open the Kasapp bot and send:\n\`/link ${code}\`${botLine}\n\nThe code expires in 10 minutes and works once. Same wallet, same balance.`;
    }


    if (msg === '/history') { if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up."; return await historyFor(user); }
    if (msg === '/receive') {
      if (!user?.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const dotkNames = await dotkNamesForAddress(user.walletAddress).catch(() => []);
      const nameLine = dotkNames.length ? `\n\nYour .k name: *${dotkNames[0]}*${dotkNames.length > 1 ? ` (+${dotkNames.length - 1} more)` : ''}` : '';
      return `📥 *Receive KAS*\n\nYour address:\n\`${user.walletAddress}\`${nameLine}\n\nShare this address or your QR code. Only send native KAS. Deposits notify you here automatically.`;
    }
    if (msg === '/support' || msg.startsWith('/support ')) {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const detail = rawMsg.slice('/support'.length).trim();
      if (!detail) { userState.step = 'AWAITING_SUPPORT'; await saveUserState(senderPhone, userState); return '🆘 *Support*\n\nDescribe the problem in your next message (include any reference or TXID). Type *cancel* to stop.'; }
      const ref = await createSupportTicket(user, detail);
      return `🆘 *Support request received*\nReference: *${ref}*\nWe will reply here. Check anytime with *status ${ref}*.`;
    }
    if (msg === '/status' || msg.startsWith('/status ')) { if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up."; return await statusLookup(user, rawMsg.slice('/status'.length).trim()); }
    if (msg === '/recipients' || msg === '/recent') {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const list = await recentRecipients(user);
      if (!list.length) return '👥 No recent recipients yet. Your last 5 people will show here after you send KAS.';
      return '👥 *Recent recipients*\n\n' + list.map((r, i) => `${i + 1}. ${r}`).join('\n') + '\n\nSend again: *again [number] [amount]*\nExample: *again 1 50*';
    }
    if (msg === '/checklist' || msg === '/onboarding') { if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up."; return onboardingChecklist(user); }
    if (msg === '/referral' || msg.startsWith('/referral ')) {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const codeArg = rawMsg.split(/\s+/)[1];
      if (codeArg) return await claimReferral(user, codeArg);
      const code = await ensureReferralCode(user); const cfg = referralConfig();
      const bot = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
      return `🎁 *Invite friends*\n\nYour code: *${code}*\nFriends send *join ${code}* on WhatsApp${bot ? ` or open https://t.me/${bot}` : ''} and add the code with */referral ${code}*.\n\n${cfg.rewardKas > 0 ? `You earn *${cfg.rewardKas} KAS* after each friend's first transaction (caps apply).` : 'Rewards are not switched on yet. Your invites still count.'}\nInvites so far: *${user.referralCount || 0}*`;
    }
    if (msg === 'charge' || msg.startsWith('charge ') || msg === '/charge' || msg.startsWith('/charge ')) {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      if ((user.role || 'user') !== 'merchant') return '🏪 Payment requests are a merchant feature. Send *become merchant* and reply YES to switch.';
      const amount = Number(rawMsg.split(/\s+/)[1]?.replace(/[,₦]/g, ''));
      if (!amount || amount <= 0) return '🏪 *Request payment*\n\nSend the amount in naira, for example:\n`charge 5000`';
      const { MerchantService } = await import('./merchant.service');
      const created = await MerchantService.createPaymentRequest(user, amount);
      return created.ok ? `${created.caption}\n\nBuyer link: ${created.link}` : created.message;
    }
    if (msg === '/sales') {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      if ((user.role || 'user') !== 'merchant') return '🏪 Sales are for merchant accounts. Send *become merchant* to switch, then *charge 5000* to request payment.';
      return await merchantSales(user);
    }
    if (msg === '/balance') {
      if (!user || !user.walletAddress) return "Looks like you don't have a wallet yet — just say Hi and I'll set one up for you.";
      
      try {
        const open = await hasOpenOperations(String(user._id));
        if (open) {
          // Money is in flight: the ledger (already debited) is the truth.
          // Showing/overwriting with the chain balance would resurrect committed funds.
          return `💰 *Wallet Balance*\n\nAddress: \`${user.walletAddress}\`\n\nBalance: *${formatBalance(user)} KAS*\n⏳ A payment is still being confirmed.`;
        }
        const onChainSompi = await KaspaService.getBalanceSompi(user.walletAddress);
        const ledgerSompi = userBalanceSompi(user);
        if (onChainSompi > ledgerSompi) {
          const { ledger } = await import('./ledger.mongo');
          await ledger.credit(String(user._id), onChainSompi - ledgerSompi, `deposit-sync:${user.walletAddress}:${onChainSompi}`);
          user = (await UserModel.findById(user._id)) || user;
        }
        return `💰 *Wallet Balance*\n\nAddress: \`${user.walletAddress}\`\n\nBalance: *${formatBalance(user)} KAS*`;
      } catch (error) {
        console.error('[ON-CHAIN BALANCE ERROR]', error);
        // Fallback to DB *only* if the RPC node goes down
        const cachedBalance = formatBalance(user);
        return `⚠️ *Network Unavailable*\nI couldn't reach the Kaspa ledger. Your last known balance was *${cachedBalance} KAS*.`;
      }
    }


    if (msg.startsWith('/setpin')) {
      const parts = rawMsg.split(' ');
      if (!user) {
        return "You'll need a wallet first — just say Hi and I'll get you set up.";
      }
      if (user.pin) {
        const oldPinInput = parts[1];
        const newPinInput = parts[2];
        if (!oldPinInput || !newPinInput || !/^\d{4,6}$/.test(oldPinInput) || !/^\d{4,6}$/.test(newPinInput)) {
          return '🔒 *Update Security PIN*\n\nUsage: */setpin [old_pin] [new_pin]*\nExample: */setpin 1234 9999*';
        }
        const verdict = await verifyPinWithLockout(user, senderPhone, oldPinInput);
        if (!verdict.ok) return pinVerdictMessage(verdict);
        if (isWeakPin(newPinInput)) return '❌ *PIN too weak.* Choose 4-6 digits that are not a sequence or repeated digit (not 1234 or 1111).';
        const salt = await bcrypt.genSalt(10);
        const hashedNewPin = await bcrypt.hash(newPinInput, salt);
        await UserModel.updateOne({ phone: senderPhone }, { pin: hashedNewPin });
        return '🔒 *Security PIN Updated Successfully!*';
      }


      const pinInput = parts[1];
      if (!pinInput || !/^\d{4,6}$/.test(pinInput)) {
        return '❌ *Invalid PIN Format*\n\nPIN must be 4 to 6 digits.\nExample: */setpin 4921*';
      }
      if (isWeakPin(pinInput)) return '❌ *PIN too weak.* Choose 4-6 digits that are not a sequence or repeated digit (not 1234 or 1111).';
      const salt = await bcrypt.genSalt(10);
      const hashedPin = await bcrypt.hash(pinInput, salt);
      await UserModel.updateOne({ phone: senderPhone }, { pin: hashedPin });
      await track('pin_set', user);
      return '🔒 *Security PIN Saved!*\n\n' + onboardingChecklist({ ...(user.toObject ? user.toObject() : user), pin: hashedPin });
    }


    if (msg === '/export') {
      if (!user) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      if (!user.pin) {
        return '⚠️ *Security PIN Required*\n\nYou must set a security PIN before viewing your secret recovery phrase.\n\nType: */setpin [4-6 digits]* to set your PIN first.';
      }
      userState.step = 'AWAITING_EXPORT_PIN';
      await saveUserState(senderPhone, userState);
      return '🔒 *Security Check*\n\nPlease reply with your 4-6 digit Security PIN to reveal your recovery phrase:';
    }


    if (isMoneyCommand(msg) && !opts.pinVerified) {
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      if (!user.pin) return '⚠️ *Security PIN Required*\n\nSet a transaction PIN first with */setpin [4-6 digits]*, then try again.';
      if (!(await moneyCommandAllowed(senderPhone))) return "⚠️ Too many payment attempts. Please wait a minute and try again.";
      // .k/.kas names resolve BEFORE the PIN prompt; the resolved address is
      // shown in the summary, stored, and re-checked before signing.
      let summaryCommand = rawMsg;
      let resolved: { display: string; address: string; parentAddress?: string } | null = null;
      const sendParts = rawMsg.split(/\s+/);
      let nameTarget = '';
      if (sendParts[0].toLowerCase() === '/send') nameTarget = sendParts[1] || '';
      else if (sendParts[0].toLowerCase() === '/again') {
        const list = await recentRecipients(user);
        nameTarget = list[Number(sendParts[1]) - 1] || '';
        if (isNameRecipient(nameTarget)) summaryCommand = `/send ${nameTarget} ${sendParts[2] || ''}`;
      }
      if (isNameRecipient(nameTarget)) {
        resolved = await resolveNameRecipient(nameTarget);
        if (!resolved) return `❌ Could not resolve *${nameTarget.toLowerCase()}*. Nothing was sent. Check the name is registered, or use a phone number or kaspa: address.`;
      }
      await saveUserState(senderPhone, { step: 'AWAITING_PIN', intent: 'COMMAND', command: rawMsg, resolvedRecipientAddress: resolved?.address } as any);
      return await confirmationSummary(user, summaryCommand, { resolvedAddress: resolved?.address, parentAddress: resolved?.parentAddress });
    }

    if (msg.startsWith('/again')) {
      const parts = rawMsg.split(/\s+/); const idx = Number(parts[1]); const amount = parts[2];
      if (!user || !idx || !amount) return 'Usage: */again [number] [amount]* — see */recipients* first.';
      const list = await recentRecipients(user); const target = list[idx - 1];
      if (!target) return 'That number is not in your recent recipients. Send *recent people* to see the list.';
      return await ChatbotService.parse(phone, `/send ${target} ${amount}`, { pinVerified: true, expectedResolvedAddress: opts.expectedResolvedAddress });
    }
    if (msg.startsWith('/send')) {
      const parts = rawMsg.split(' ');
      const targetRecipient = parts[1];
      const amountStr = parts[2];


      if (!targetRecipient || !amountStr) {
        return "Usage: *send [phone_or_address] [amount_kas]*\n\n• Global Transfer: `send +12025550123 10`\n• Local Transfer: `send 08012345678 10`\n• External Wallet: `send kaspa:qq123... 10`\n• Name: `send alice.k 10` or `send name.kas 10`";
      }


      let amountSompi: bigint;
      try { amountSompi = kasToSompi(amountStr); } catch { return 'Please enter a valid KAS amount.'; }
      const amount = Number(amountSompi) / 100000000;
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      
      // ==========================================
      // 🛡️ RE-WIRED: ON-CHAIN SEND BALANCE CHECK
      // ==========================================
      let liveSompi: bigint;
      try {
        liveSompi = await KaspaService.getBalanceSompi(user.walletAddress);
      } catch (error) {
        return `⚠️ I couldn't reach the Kaspa ledger to verify your funds. Please try again in a minute.`;
      }
      
      if (liveSompi < amountSompi) {
        return `❌ Insufficient funds. You have *${Number(liveSompi) / 100000000} KAS*, but tried to send *${amount} KAS*.`;
      }


      const isChainAddress = targetRecipient.toLowerCase().startsWith('kaspa:') || targetRecipient.toLowerCase().startsWith('kaspatest:');
      const isName = isNameRecipient(targetRecipient);
      let toAddress = targetRecipient;
      let recipientUser: any = null;
      let normalizedTargetPhone = '';

      if (isName) {
        // Re-resolve immediately before signing; fail closed on 404/mismatch
        // with the address shown at PIN confirmation.
        const resolved = await resolveNameRecipient(targetRecipient);
        if (!resolved) return `❌ Could not resolve *${targetRecipient.toLowerCase()}* just now. Nothing was sent. Please try again.`;
        if (opts.expectedResolvedAddress && resolved.address.toLowerCase() !== opts.expectedResolvedAddress.toLowerCase()) {
          return `⚠️ *${resolved.display}* now points to a different address than the one you confirmed. Nothing was sent. Start again and check the resolved address carefully.`;
        }
        toAddress = resolved.address;
      } else if (!isChainAddress) {
        normalizedTargetPhone = normalizePhone(targetRecipient);
        if (!normalizedTargetPhone) return "❌ Invalid phone number. Please include the country code for international numbers.";
        if (normalizedTargetPhone === senderPhone) return "You can't transfer KAS to your own phone number!";
        recipientUser = (await UserModel.findOne({ phone: normalizedTargetPhone })) || (await provisionUser(normalizedTargetPhone));
        if (!recipientUser) return '❌ Could not prepare the recipient wallet. Please try again.';
        toAddress = recipientUser.walletAddress!;
      }


      const outcome = await sendFromUser(user, toAddress, formatKas(amountSompi, 8), { recipientLabel: isName ? targetRecipient.toLowerCase() : isChainAddress ? targetRecipient : normalizedTargetPhone });
      if (outcome.status === 'REJECTED') {
        return outcome.reason === 'INSUFFICIENT'
          ? `Insufficient balance. You have *${formatBalance(await UserModel.findById(user._id) || user)} KAS*.`
          : `❌ *Transfer failed.* Your KAS was not deducted.\n${outcome.message || ''}`.trim();
      }
      if (outcome.status === 'PENDING') {
        return '⏳ *Transfer submitted.* We are confirming it on the network. You will not be charged twice, and if it did not go through your KAS is returned automatically.';
      }


      const txId = outcome.op.txids[outcome.op.txids.length - 1];
      await markFirstTx(user); await track('send_completed', user, { sompi: amountSompi.toString() });
      const after = (await UserModel.findById(user._id)) || user;


      if (isChainAddress || isName) {
        const shown = isName ? `*${targetRecipient.toLowerCase()}* (\`${toAddress.slice(0, 12)}...${toAddress.slice(-6)}\`)` : `\`${targetRecipient.slice(0, 12)}...${targetRecipient.slice(-6)}\``;
        return `✅ *On-Chain Transfer Successful!*\n\n• *Sent:* ${formatKas(amountSompi)} KAS\n• *Recipient:* ${shown}\n• *TXID:* \`${txId}\`\n\n💳 *New Balance:* ${formatBalance(after)} KAS`;
      }


      // The recipient's wallet now holds the funds on chain. Credit their ledger once for this payout.
      const { ledger } = await import('./ledger.mongo');
      await ledger.credit(String(recipientUser._id), amountSompi, `recv:${outcome.op.key}`);
      const recipientAfter = (await UserModel.findById(recipientUser._id)) || recipientUser;


      const recipientNotificationText = `🎉 *You received KAS!*\n\n• *Amount:* ${formatKas(amountSompi)} KAS\n• *From:* ${senderPhone}\n• *New Balance:* ${formatBalance(recipientAfter)} KAS\n\nType *balance* to view your total wallet funds or *help* to spend it!`;


      if (!recipientUser.firstFundedAt) await UserModel.updateOne({ _id: recipientUser._id }, { $set: { firstFundedAt: new Date() } });
      try { await notifyUser(recipientAfter, recipientNotificationText); } catch (err) { console.error('[RECIPIENT_NOTIFICATION_ERROR]', err); }


      return `✅ *Transfer Successful!*\n\nSent *${formatKas(amountSompi)} KAS* to *${normalizedTargetPhone}*.\n• *TXID:* \`${txId}\`\nYour new balance is *${formatBalance(after)} KAS*.`;
    }


    if (msg.startsWith('/voucher')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 2) return 'Usage: /voucher [amount]\nExample: /voucher 50';


      let voucherSompi: bigint;
      try { voucherSompi = kasToSompi(parts[1]); } catch { return 'Please enter a valid amount.'; }
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      if (userBalanceSompi(user) < voucherSompi) return `❌ Insufficient balance. You have ${formatBalance(user)} KAS.`;


      const created = await createVoucher(user, formatKas(voucherSompi, 8));
      if (created.status === 'INSUFFICIENT') return `❌ Insufficient balance.`;
      if (created.status === 'FAILED') return `❌ Voucher creation failed. Your KAS was not deducted. ${created.message || ''}`.trim();
      if (created.status === 'PENDING') return '⏳ *Voucher in progress.* We are confirming the funding on the network. Your code will be sent as soon as it is ready, and you will not be charged twice.';


      return `✅ *Recharge Card Created*\n\nCode: *${created.code}*\nAmount: ${formatKas(voucherSompi)} KAS\n\nThe funds are held by KasApp until the card is redeemed.`;
    }


    if (msg.startsWith('/redeem')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 2) return 'Just need the code!\nUsage: redeem [code]\nExample: `redeem KASP-3D8A-AB8B-846F-2774`';
     
      let currentUser = user;
      if (!currentUser || !currentUser.walletAddress) {
        currentUser = (await provisionUser(senderPhone)) || (await UserModel.findOne({ phone: senderPhone }));
        if (!currentUser) return '❌ Could not prepare your wallet. Please try again.';
      }


      const code = normalizeVoucherCode(parts[1]);
      const redeemed = await redeemOnChain(code, currentUser);


      if (redeemed.status === 'INVALID') return "❌ *Invalid or Already Used Voucher Code.* Please check the code and try again.";
      if (redeemed.status === 'FAILED') return `❌ Redemption failed: ${redeemed.message || 'the network did not accept it'}. Your voucher is still valid, please try again.`;
      if (redeemed.status === 'PENDING') return '⏳ *Redemption in progress.* We are confirming it on the network. The funds will arrive in your wallet shortly and the voucher cannot be used twice.';


      if (!currentUser.firstFundedAt) await UserModel.updateOne({ _id: currentUser._id }, { $set: { firstFundedAt: new Date() } });
      await track('voucher_redeemed', currentUser);
      const refreshed = (await UserModel.findById(currentUser._id)) || currentUser;
      const finalTxID = redeemed.op!.txids[redeemed.op!.txids.length - 1];
      return (
        `🎉 *Voucher Successfully Redeemed!*\n\n` +
        `• *Amount Credited:* +${formatKas(kasToSompi(redeemed.amount!))} KAS\n` +
        `• *TXID:* \`${finalTxID}\`\n\n` +
        `💳 *Your New Balance:* *${formatBalance(refreshed)} KAS*\n\n` +
        `Type *help bills* to spend your KAS on airtime or utilities!`
      );
    }


    if (msg.startsWith('/airtime')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 4) return 'I need a few more details for that.\nUsage: airtime [network] [phone] [amount in naira]\nExample: airtime MTN 08012345678 1000';
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const network = parts[1].toUpperCase();
      const targetPhone = normalizePhone(parts[2]);
      const amountNaira = parseFloat(parts[3]);
      if (isNaN(amountNaira) || amountNaira <= 0) return "That amount doesn't look right — try a positive number.";
      const requiredKAS = await nairaToKAS(amountNaira);
      if (userBalanceSompi(user) < kasToSompi(requiredKAS)) return "You're a little short on balance for that — you'd need " + requiredKAS.toFixed(4) + ' KAS.';
      return await settleBillWithKas(user, requiredKAS, { provider: 'FLUTTERWAVE', kind: 'airtime', target: targetPhone, network: network, amountNaira }, '📱 *Airtime purchase successful!*');
    }


    if (msg.startsWith('/data')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 4) return 'I need a few more details for that.\nUsage: data [network] [phone] [amount in naira]\nExample: `data MTN 08012345678 1000`';
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const network = parts[1].toUpperCase();
      const targetPhone = normalizePhone(parts[2]);
      const amountNaira = parseFloat(parts[3]);
      if (isNaN(amountNaira) || amountNaira <= 0) return "That amount doesn't look right — try a positive number.";
      const requiredKAS = await nairaToKAS(amountNaira);
      if (userBalanceSompi(user) < kasToSompi(requiredKAS)) return "You're a little short on balance for that — you'd need " + requiredKAS.toFixed(4) + ' KAS.';
      return await settleBillWithKas(user, requiredKAS, { provider: 'FLUTTERWAVE', kind: 'data', target: targetPhone, network: network, amountNaira }, '📶 *Data purchase successful!*');
    }


    if (msg.startsWith('/convert')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 3) return 'Usage: convert [network] [airtime_naira_amount]\nExample: `convert MTN 1000`';
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const network = parts[1].toUpperCase();
      const amountNaira = parseFloat(parts[2]);
      if (isNaN(amountNaira) || amountNaira <= 0) return "Invalid airtime amount.";
      const kasEquivalent = await nairaToKAS(amountNaira * 0.85);
      return `📱 *Airtime to KAS Swap Request*\n\n• *Network:* ${network}\n• *Airtime Value:* ₦${amountNaira.toLocaleString()}\n• *You Receive:* ~${kasEquivalent.toFixed(4)} KAS (after 15% provider fee)\n\nTo complete, transfer ₦${amountNaira} airtime to our operational line (*08012345678*), then reply with your transfer reference.`;
    }


    if (msg.startsWith('/electricity')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 4) return 'I need a few more details for that.\nUsage: electricity [provider] [meter number] [amount in naira]';
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const provider = parts[1].toUpperCase();
      const meterNumber = parts[2];
      const amountNaira = parseFloat(parts[3]);
      if (isNaN(amountNaira) || amountNaira <= 0) return "That amount doesn't look right — try a positive number.";
      const requiredKAS = await nairaToKAS(amountNaira);
      if (userBalanceSompi(user) < kasToSompi(requiredKAS)) return "You're a little short on balance for that — you'd need " + requiredKAS.toFixed(4) + ' KAS.';
      return await settleBillWithKas(user, requiredKAS, { provider: 'FLUTTERWAVE', kind: 'electricity', target: meterNumber, network: provider, amountNaira }, '💡 *Electricity payment successful!*');
    }


    if (msg.startsWith('/water')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 4) return 'I need a few more details for that.\nUsage: water [provider] [account number] [amount in naira]';
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const provider = parts[1].toUpperCase();
      const accountNumber = parts[2];
      const amountNaira = parseFloat(parts[3]);
      if (isNaN(amountNaira) || amountNaira <= 0) return "That amount doesn't look right — try a positive number.";
      const requiredKAS = await nairaToKAS(amountNaira);
      if (userBalanceSompi(user) < kasToSompi(requiredKAS)) return "You're a little short on balance for that — you'd need " + requiredKAS.toFixed(4) + ' KAS.';
      return await settleBillWithKas(user, requiredKAS, { provider: 'FLUTTERWAVE', kind: 'water', target: accountNumber, network: provider, amountNaira }, '🚰 *Water payment successful!*');
    }


    if (msg.startsWith('/cable')) {
      const parts = rawMsg.split(' ');
      if (parts.length < 4) return 'I need a few more details for that.\nUsage: cable [provider] [smartcard number] [amount in naira]';
      if (!user || !user.walletAddress) return "You'll need a wallet first — just say Hi and I'll get you set up.";
      const provider = parts[1].toUpperCase();
      const smartcardNumber = parts[2];
      const amountNaira = parseFloat(parts[3]);
      if (isNaN(amountNaira) || amountNaira <= 0) return "That amount doesn't look right — try a positive number.";
      const requiredKAS = await nairaToKAS(amountNaira);
      if (userBalanceSompi(user) < kasToSompi(requiredKAS)) return "You're a little short on balance for that — you'd need " + requiredKAS.toFixed(4) + ' KAS.';
      return await settleBillWithKas(user, requiredKAS, { provider: 'FLUTTERWAVE', kind: 'cable', target: smartcardNumber, network: provider, amountNaira }, '📺 *Cable payment successful!*');
    }


    if (msg.startsWith('/help') || msg === '/menu' || msg.startsWith('/menu ')) {
      const topic = msg.split(' ')[1] || 'main';
      return helpText(topic);
    }


    return "Sorry, I didn't quite catch that. Type *help* to see everything I can do.";
  },
};


