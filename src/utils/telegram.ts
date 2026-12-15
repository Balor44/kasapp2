import crypto from 'crypto';

/**
 * Pure helpers for the Telegram adapter. No I/O here, so every function is unit tested.
 * The adapter itself lives in routes/telegram.routes.ts and services/telegram.service.ts;
 * all wallet/bills/voucher logic stays in the shared ChatbotService core.
 */

export interface TelegramIncoming {
  updateId?: number;
  chatId: number;
  chatType: string;
  telegramId: string;
  username?: string;
  isBot: boolean;
  text?: string;
  callbackData?: string;
  callbackQueryId?: string;
  contact?: { phoneNumber: string; userId?: number };
}

/** Constant-time check of Telegram's X-Telegram-Bot-Api-Secret-Token header. Fails closed. */
export function verifyTelegramSecret(headerValue: unknown, secret: string | undefined): boolean {
  if (!secret || typeof headerValue !== 'string' || headerValue.length === 0) return false;
  const given = Buffer.from(headerValue);
  const expected = Buffer.from(secret);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

/** Extracts the fields the adapter needs from a Bot API update. Returns null for anything unusable. */
export function parseTelegramUpdate(body: any): TelegramIncoming | null {
  if (!body || typeof body !== 'object') return null;

  const callback = body.callback_query;
  if (callback?.message?.chat?.id !== undefined && callback.from?.id !== undefined) {
    return {
      updateId: typeof body.update_id === 'number' ? body.update_id : undefined,
      chatId: callback.message.chat.id,
      chatType: callback.message.chat.type || '',
      telegramId: String(callback.from.id),
      username: callback.from.username,
      isBot: Boolean(callback.from.is_bot),
      callbackData: typeof callback.data === 'string' ? callback.data : undefined,
      callbackQueryId: callback.id !== undefined ? String(callback.id) : undefined,
    };
  }

  const message = body.message;
  if (message?.chat?.id === undefined || message.from?.id === undefined) return null;
  return {
    updateId: typeof body.update_id === 'number' ? body.update_id : undefined,
    chatId: message.chat.id,
    chatType: message.chat.type || '',
    telegramId: String(message.from.id),
    username: message.from.username,
    isBot: Boolean(message.from.is_bot),
    text: typeof message.text === 'string' ? message.text : undefined,
    contact: message.contact?.phone_number
      ? { phoneNumber: String(message.contact.phone_number), userId: message.contact.user_id }
      : undefined,
  };
}

/**
 * Normalises a Telegram slash command for the shared core:
 * "/balance@KasappBot" -> "/balance", "/start" -> "hi" is handled by the caller.
 * Returns null when the text is not a slash command.
 */
export function normalizeTelegramCommand(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const [head, ...rest] = trimmed.split(/\s+/);
  const command = head.split('@')[0].toLowerCase();
  return [command, ...rest].join(' ');
}

/** Inline-button callback data -> the same internal command text WhatsApp buttons produce. */
export function callbackToCommand(data: string | undefined): string | null {
  switch (data) {
    case 'menu:balance': return '/balance';
    case 'menu:help': return '/help';
    case 'menu:bills': return '/help bills';
    case 'menu:redeem': return '/help redeem';
    case 'menu:send': return '/help send';
    case 'menu:wallet': return '/help wallet';
    case 'menu:switch': return '/switchrole';
    case 'menu:settings': return '/settings';
    case 'menu:history': return '/history';
    case 'menu:receive': return '/receive';
    case 'menu:vouchers': return '/help vouchers';
    case 'menu:recipients': return '/recipients';
    case 'menu:checklist': return '/checklist';
    case 'menu:referral': return '/referral';
    case 'menu:sales': return '/sales';
    case 'menu:charge': return 'charge';
    case 'menu:subscriptions': return 'subscriptions';
    case 'menu:support': return '/support';
    default: return null;
  }
}

/**
 * Commands that move money out of the wallet. On Telegram these always ask for the
 * transaction PIN first (the pending command is held in the shared user state).
 * Redeeming a voucher only credits the user, so it is not gated, matching WhatsApp.
 */
const FINANCIAL_COMMANDS = ['/send', '/voucher', '/airtime', '/data', '/electricity', '/cable', '/water', '/again'];
export function isFinancialCommand(command: string): boolean {
  const head = command.trim().split(/\s+/)[0]?.toLowerCase();
  return FINANCIAL_COMMANDS.includes(head);
}

/**
 * Converts the deterministic natural-language forms the core already understands
 * ("airtime MTN 0801... 1000", "send 0801... 10") into slash commands, so the
 * Telegram PIN gate cannot be bypassed by phrasing. Returns null for anything else;
 * free text then goes to the shared AI parser.
 */
export function naturalToCommand(rawText: string): string | null {
  const rawMsg = rawText.trim();
  const patterns: Array<[RegExp, (...groups: string[]) => string]> = [
    [/^(?:buy\s+)?airtime\s+(mtn|airtel|glo|9mobile)\s+(\+?\d{10,14})\s+(\d+)$/i,
      (n, p, a) => `/airtime ${n.toUpperCase()} ${p} ${a}`],
    [/^(?:buy\s+)?data\s+(mtn|airtel|glo|9mobile)\s+(\+?\d{10,14})\s+(\d+)$/i,
      (n, p, a) => `/data ${n.toUpperCase()} ${p} ${a}`],
    [/^(?:pay\s+)?electricity\s+(ikedc|ekedc|aedc|kedco|phed|ibedc|eedc|kaedco|jed|bedc|yedc)\s+(\d+)\s+(\d+)$/i,
      (n, m, a) => `/electricity ${n.toUpperCase()} ${m} ${a}`],
    [/^(?:pay\s+)?cable\s+(dstv|gotv|startimes|showmax)\s+(\d+)\s+(\d+)$/i,
      (n, s, a) => `/cable ${n.toUpperCase()} ${s} ${a}`],
    [/^(?:pay\s+)?water\s+([a-zA-Z]+)\s+(\d+)\s+(\d+)$/i,
      (n, acc, a) => `/water ${n.toUpperCase()} ${acc} ${a}`],
    [/^(?:create\s+)?voucher\s+(\d+(?:\.\d+)?)$/i,
      (a) => `/voucher ${a}`],
    [/^(?:send|transfer)\s+([a-zA-Z0-9:+.-]+)\s+(\d+(?:\.\d+)?)$/i,
      (r, a) => `/send ${r} ${a}`],
    [/^(?:send|transfer)\s+(\d+(?:\.\d+)?)\s*(?:kas)?\s*(?:to)?\s*([a-zA-Z0-9:+.-]+)$/i,
      (a, r) => `/send ${r} ${a}`],
  ];
  for (const [regex, build] of patterns) {
    const match = rawMsg.match(regex);
    if (match) return build(...match.slice(1));
  }
  return null;
}

/**
 * The core formats replies with WhatsApp markdown (*bold*, `code`, ```blocks```).
 * Telegram is sent as plain text (no parse_mode, so addresses and underscores can
 * never break parsing); this strips the markers so the text reads cleanly.
 */
export function toTelegramPlainText(text: string): string {
  return text
    .replace(/```/g, '')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1');
}

/** Splits a reply into Telegram-sized chunks (4096 chars), preferring line breaks. */
export function chunkTelegramText(text: string, limit = 4096): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}
