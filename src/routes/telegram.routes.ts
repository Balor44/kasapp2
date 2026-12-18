import { Router, Request, Response } from 'express';
import { UserModel } from '../models/User';
import { ChatbotService } from '../services/chatbot.service';
import { parseWhatsAppMessage } from '../services/aiParser';
import { provisionUser } from '../services/user.service';
import { getUserState, saveUserState, clearUserState, redisClient } from '../services/userState.service';
import { consumeLinkCode } from '../services/telegramLink.service';
import {
  answerTelegramCallback,
  sendTelegramMessage,
  sendTelegramPhoto,
  telegramConfigured,
  TELEGRAM_MENU_MARKUP,
  TELEGRAM_REMOVE_KEYBOARD_MARKUP,
  TELEGRAM_SHARE_CONTACT_MARKUP,
} from '../services/telegram.service';
import {
  callbackToCommand,
  isFinancialCommand,
  naturalToCommand,
  normalizeTelegramCommand,
  parseTelegramUpdate,
  verifyTelegramSecret,
  TelegramIncoming,
} from '../utils/telegram';
import { normalizePhone } from '../utils/phone';
import { naturalAlias } from '../utils/menu';
import { enterMessage } from '../utils/requestContext';

/**
 * Telegram adapter.
 *
 * WhatsApp and Telegram are two front doors into the same Kasapp core and the
 * same MongoDB database. A Telegram account is linked to the existing
 * phone-keyed user (User.telegramId), and from then on every command is handed
 * to ChatbotService.processIncomingMessage(phone, text) — exactly what the
 * WhatsApp route does. No wallet, bills or voucher logic is duplicated here.
 *
 * Channel note: WhatsApp is positioned as the naira bills channel; Telegram
 * exposes the full wallet command set already in the core. This adapter adds
 * no conversion, OTC or fiat-collection logic of its own.
 *
 * Money-out commands on Telegram always require the transaction PIN first.
 */

const router = Router();

const LINK_PROMPT =
  '👋 Welcome to Kasapp on Telegram!\n\n' +
  'To use your Kasapp wallet here, link this Telegram account to your phone number:\n\n' +
  '1. Tap "Share my phone number" below, or\n' +
  '2. On WhatsApp, send /linktelegram to Kasapp, then send the code here as /link CODE\n\n' +
  'Same wallet, same balance as WhatsApp.';

async function findLinkedUser(telegramId: string) {
  return UserModel.findOne({ telegramId });
}

/**
 * Links telegramId to the user with this phone, creating the wallet first when
 * the phone is new (same provisioning path as WhatsApp signup). Refuses to
 * steal an identity: a phone already linked to another Telegram account, or a
 * Telegram account already linked to another phone, is left untouched.
 */
async function linkTelegramToPhone(
  incoming: TelegramIncoming,
  phone: string
): Promise<{ ok: boolean; message: string; isNewUser?: boolean }> {
  const alreadyLinked = await findLinkedUser(incoming.telegramId);
  if (alreadyLinked) {
    return alreadyLinked.phone === phone
      ? { ok: true, message: '✅ This Telegram account is already linked to your Kasapp wallet.' }
      : { ok: false, message: '⚠️ This Telegram account is already linked to a different Kasapp wallet. Contact support if that is wrong.' };
  }

  let user = await UserModel.findOne({ phone });
  let isNewUser = false;
  if (!user) {
    user = (await provisionUser(phone)) || (await UserModel.findOne({ phone }));
    isNewUser = true;
  }
  if (!user) return { ok: false, message: '❌ Could not prepare your wallet. Please try again.' };

  if (user.telegramId && user.telegramId !== incoming.telegramId) {
    return { ok: false, message: '⚠️ That phone number is already linked to a different Telegram account. Contact support if that is wrong.' };
  }

  await UserModel.updateOne(
    { _id: user._id },
    { $set: { telegramId: incoming.telegramId, telegramUsername: incoming.username, telegramLinkedAt: new Date() } }
  );

  const pinHint = user.pin ? '' : '\n\n🔒 Set a transaction PIN with /setpin 4921 (choose your own 4-6 digits) before sending KAS or paying bills.';
  return {
    ok: true,
    isNewUser,
    message:
      (isNewUser
        ? `🎉 Welcome to Kasapp! I created a wallet for ${phone}.\n\nYour address:\n${user.walletAddress}`
        : `✅ Linked! This Telegram account now uses your Kasapp wallet for ${phone} — same balance as WhatsApp.`) +
      pinHint +
      '\n\nType /help to see what I can do.',
  };
}

async function handleContact(incoming: TelegramIncoming): Promise<void> {
  const contact = incoming.contact!;
  // Only trust a contact the sender shared about themselves.
  if (contact.userId !== undefined && String(contact.userId) !== incoming.telegramId) {
    await sendTelegramMessage(incoming.chatId, '⚠️ Please share your own phone number, not someone else\'s contact.');
    return;
  }
  const phone = normalizePhone(contact.phoneNumber);
  if (!phone) {
    await sendTelegramMessage(incoming.chatId, '⚠️ That phone number could not be read. Please try again, or link with a code from WhatsApp (/linktelegram there, then /link CODE here).');
    return;
  }
  const result = await linkTelegramToPhone(incoming, phone);
  await sendTelegramMessage(incoming.chatId, result.message, {
    replyMarkup: result.ok ? TELEGRAM_MENU_MARKUP : TELEGRAM_REMOVE_KEYBOARD_MARKUP,
  });
}

async function handleLinkCode(incoming: TelegramIncoming, code: string): Promise<void> {
  const phone = await consumeLinkCode(code);
  if (!phone) {
    await sendTelegramMessage(
      incoming.chatId,
      '⚠️ That link code is invalid, expired or already used. Send /linktelegram on WhatsApp to get a fresh code (valid 10 minutes), then send /link CODE here.'
    );
    return;
  }
  const result = await linkTelegramToPhone(incoming, phone);
  await sendTelegramMessage(incoming.chatId, result.message, {
    replyMarkup: result.ok ? TELEGRAM_MENU_MARKUP : TELEGRAM_REMOVE_KEYBOARD_MARKUP,
  });
}

/** Money-out: hand to the core, which prompts for PIN and enforces lockout/limits/kill-switch. */
async function gateFinancialCommand(incoming: TelegramIncoming, user: any, command: string): Promise<void> {
  const reply = await ChatbotService.processIncomingMessage(user.phone, command);
  await sendTelegramMessage(incoming.chatId, reply);
}

async function runCoreCommand(incoming: TelegramIncoming, user: any, command: string): Promise<void> {
  if (isFinancialCommand(command)) {
    await gateFinancialCommand(incoming, user, command);
    return;
  }
  const reply = await ChatbotService.processIncomingMessage(user.phone, command);
  await sendTelegramMessage(incoming.chatId, reply);
}

/** Free text: deterministic forms first, then the shared AI intent parser. */
async function handleFreeText(incoming: TelegramIncoming, user: any, text: string): Promise<void> {
  const deterministic = naturalToCommand(text);
  if (deterministic) {
    await runCoreCommand(incoming, user, deterministic);
    return;
  }

  const lower = text.trim().toLowerCase();
  const alias = naturalAlias(text);
  if (alias?.kind === 'command') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, alias.command);
    await sendTelegramMessage(incoming.chatId, reply, alias.command === '/help' ? { replyMarkup: TELEGRAM_MENU_MARKUP } : {});
    return;
  }
  if (alias?.kind === 'prompt') { await sendTelegramMessage(incoming.chatId, alias.text); return; }
  if (alias?.kind === 'submenu') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, alias.menu === 'main' ? '/help' : `/help ${alias.menu}`);
    await sendTelegramMessage(incoming.chatId, reply, { replyMarkup: TELEGRAM_MENU_MARKUP });
    return;
  }
  if (['hi', 'hello', 'start', 'export seed', 'show seed'].includes(lower) || lower.startsWith('help ') || /^(redeem|claim|status|again|setpin|charge)\b/i.test(text.trim())) {
    const reply = await ChatbotService.processIncomingMessage(user.phone, text);
    await sendTelegramMessage(incoming.chatId, reply);
    return;
  }

  // Same AI rate limit as the WhatsApp route.
  try {
    const rateLimitKey = `kasapp:ai_limit:tg:${incoming.telegramId}`;
    const reqCount = await redisClient.incr(rateLimitKey);
    if (reqCount === 1) await redisClient.expire(rateLimitKey, 60);
    if (reqCount > 10) {
      await sendTelegramMessage(incoming.chatId, "⚠️ You're sending messages a bit too quickly. Please wait a minute before chatting again.");
      return;
    }
  } catch {
    // Redis hiccup: fall through to the parser rather than dropping the message.
  }

  const parsed = await parseWhatsAppMessage(text);
  switch (parsed.intent) {
    case 'BALANCE':
      await runCoreCommand(incoming, user, '/balance');
      return;
    case 'GET_ADDRESS':
      await sendTelegramMessage(
        incoming.chatId,
        user.walletAddress
          ? `Here is your personal Kasapp deposit address!\n\n${user.walletAddress}\n\nTip: Only send native KAS to this address.`
          : "We couldn't find your wallet address. Please contact support."
      );
      return;
    case 'GET_SECRET_PHRASE':
      await runCoreCommand(incoming, user, '/export');
      return;
    case 'REDEEM_VOUCHER': {
      const code = parsed.voucherCode || text.replace(/redeem/i, '').trim();
      if (!code) {
        await sendTelegramMessage(incoming.chatId, '⚠️ Please provide the voucher code you want to redeem.\nExample: /redeem KASP-XXXX-XXXX-XXXX-XXXX');
        return;
      }
      await runCoreCommand(incoming, user, `/redeem ${code}`);
      return;
    }
    case 'SEND_KAS': {
      if (!parsed.amount || !parsed.recipient) {
        await sendTelegramMessage(incoming.chatId, parsed.conversationalReply || 'Please specify amount and recipient. Example: send 08012345678 50');
        return;
      }
      await runCoreCommand(incoming, user, `/send ${parsed.recipient} ${parsed.amount}`);
      return;
    }
    case 'BUY_AIRTIME':
    case 'BUY_DATA': {
      if (!parsed.amount) {
        await sendTelegramMessage(incoming.chatId, parsed.conversationalReply || 'Please specify the amount in naira. Example: airtime MTN 08012345678 1000');
        return;
      }
      const kind = parsed.intent === 'BUY_AIRTIME' ? '/airtime' : '/data';
      const provider = (parsed.provider || 'MTN').toUpperCase();
      const target = parsed.targetPhone || parsed.recipient || user.phone;
      await runCoreCommand(incoming, user, `${kind} ${provider} ${target} ${parsed.amount}`);
      return;
    }
    case 'PAY_ELECTRICITY': {
      if (!parsed.amount || !parsed.meterNumber) {
        await sendTelegramMessage(incoming.chatId, parsed.conversationalReply || 'Please specify amount, provider and meter number. Example: electricity IKEDC 1234567890 5000');
        return;
      }
      await runCoreCommand(incoming, user, `/electricity ${(parsed.provider || '').toUpperCase()} ${parsed.meterNumber} ${parsed.amount}`);
      return;
    }
    case 'BUY_TV': {
      if (!parsed.amount || !parsed.smartcardNumber) {
        await sendTelegramMessage(incoming.chatId, parsed.conversationalReply || 'Please specify amount, provider and smartcard number. Example: cable DSTV 1234567890 8500');
        return;
      }
      await runCoreCommand(incoming, user, `/cable ${(parsed.provider || '').toUpperCase()} ${parsed.smartcardNumber} ${parsed.amount}`);
      return;
    }
    case 'SET_PIN':
      // Never set a PIN from AI-extracted text; the explicit command is unambiguous.
      await sendTelegramMessage(incoming.chatId, '🔒 To set or change your PIN, send: /setpin 4921 (choose your own 4-6 digits).');
      return;
    case 'HELP':
      await runCoreCommand(incoming, user, '/help');
      return;
    default:
      await sendTelegramMessage(
        incoming.chatId,
        parsed.conversationalReply || "I'm here to help! Type /help to see everything I can do."
      );
  }
}

async function handleUpdate(incoming: TelegramIncoming): Promise<void> {
  // Private chats only: PINs and seed export must never happen in a group.
  if (incoming.chatType !== 'private' || incoming.isBot) return;

  if (incoming.contact) {
    await handleContact(incoming);
    return;
  }

  let text = incoming.text?.trim();
  if (incoming.callbackData) {
    if (incoming.callbackQueryId) {
      await answerTelegramCallback(incoming.callbackQueryId).catch(() => undefined);
    }
    text = callbackToCommand(incoming.callbackData) || undefined;
    if (!text) return;
  }
  if (!text) return;

  const command = normalizeTelegramCommand(text);

  // Linking commands work before the account is linked.
  if (command?.startsWith('/link ')) {
    await handleLinkCode(incoming, command.slice('/link '.length));
    return;
  }
  if (command?.startsWith('/start ')) {
    // Deep link: t.me/<bot>?start=CODE
    await handleLinkCode(incoming, command.slice('/start '.length));
    return;
  }

  const user = await findLinkedUser(incoming.telegramId);
  if (!user) {
    await sendTelegramMessage(incoming.chatId, LINK_PROMPT, {
      replyMarkup: TELEGRAM_SHARE_CONTACT_MARKUP,
    });
    return;
  }

  const state = await getUserState(user.phone);

  // Pending PIN confirmation (core AWAITING_PIN; legacy TG_AWAITING_PIN states
  // from pre-PR#3 builds are cancelled so the user re-sends the command).
  if (state.step === 'TG_AWAITING_PIN') {
    await clearUserState(user.phone);
    await sendTelegramMessage(incoming.chatId, 'Session expired. Please send the command again.');
    return;
  }
  if (state.step === 'AWAITING_PIN' || state.step === 'AWAITING_ADMIN_PIN') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, text);
    await sendTelegramMessage(incoming.chatId, reply, { replyMarkup: TELEGRAM_MENU_MARKUP });
    return;
  }

  // Role toggle YES/NO confirmation is owned by the shared core.
  if (state.step === 'AWAITING_ROLE_CONFIRM') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, text);
    await sendTelegramMessage(incoming.chatId, reply, { replyMarkup: TELEGRAM_MENU_MARKUP });
    return;
  }

  // Seed-export PIN step is owned by the shared core state machine.
  if (state.step === 'AWAITING_EXPORT_PIN') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, text);
    await sendTelegramMessage(incoming.chatId, reply);
    return;
  }

  if (command === '/start') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, 'hi');
    await sendTelegramMessage(incoming.chatId, reply, { replyMarkup: TELEGRAM_MENU_MARKUP });
    return;
  }
  if (command === '/link') {
    await sendTelegramMessage(incoming.chatId, '✅ This Telegram account is already linked to your Kasapp wallet.');
    return;
  }

  if (state.step === 'AWAITING_SUPPORT') {
    const reply = await ChatbotService.processIncomingMessage(user.phone, text);
    await sendTelegramMessage(incoming.chatId, reply);
    return;
  }
  if (command === '/receive' && user.walletAddress) {
    try {
      const QRCode = (await import('qrcode')).default;
      const png = await QRCode.toBuffer(user.walletAddress, { type: 'png', width: 600, margin: 2 });
      await sendTelegramPhoto(incoming.chatId, png, `Receive KAS\n${user.walletAddress}`);
    } catch { await runCoreCommand(incoming, user, command); }
    return;
  }
  if (command === '/help' || command === '/menu' || command?.startsWith('/help ')) {
    const reply = await ChatbotService.processIncomingMessage(user.phone, command);
    await sendTelegramMessage(incoming.chatId, reply, { replyMarkup: TELEGRAM_MENU_MARKUP });
    return;
  }
  if (command) {
    await runCoreCommand(incoming, user, command);
    return;
  }

  await handleFreeText(incoming, user, text);
}

router.post('/webhook', async (req: Request, res: Response) => {
  if (!telegramConfigured()) {
    // Fail closed: without a bot token + webhook secret the adapter is off.
    res.status(503).json({ error: 'Telegram adapter is not configured' });
    return;
  }
  if (!verifyTelegramSecret(req.headers['x-telegram-bot-api-secret-token'], process.env.TELEGRAM_WEBHOOK_SECRET)) {
    res.sendStatus(401);
    return;
  }

  // Acknowledge immediately, like the WhatsApp route, so Telegram does not retry.
  res.sendStatus(200);

  try {
    const incoming = parseTelegramUpdate(req.body);
    if (!incoming) return;
    if (incoming.updateId !== undefined) {
      enterMessage(`tg:${incoming.updateId}`);
      // Anti-replay guard, same pattern as WhatsApp message ids.
      const isNew = await redisClient.set(`kasapp:tg_seen:${incoming.updateId}`, '1', 'EX', 86400, 'NX');
      if (!isNew) return;
    }
    await handleUpdate(incoming);
  } catch (error) {
    console.error('[Telegram Webhook Error]:', error);
  }
});

export default router;
