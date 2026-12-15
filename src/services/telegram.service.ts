import { chunkTelegramText, toTelegramPlainText } from '../utils/telegram';

/**
 * Thin Telegram Bot API client. The bot token comes from the environment only
 * (TELEGRAM_BOT_TOKEN) and is never logged. Replies are plain text: the shared
 * core formats for WhatsApp markdown, which is stripped before sending.
 */

const API_BASE = 'https://api.telegram.org';

export function telegramConfigured(): boolean {
  return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_WEBHOOK_SECRET);
}

async function callBotApi(method: string, payload: Record<string, any>): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const response = await fetch(`${API_BASE}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    // Telegram error bodies contain a description, never the token.
    const body = await response.text().catch(() => '');
    throw new Error(`Telegram ${method} failed (${response.status}): ${body.slice(0, 200)}`);
  }
}

export interface SendOptions {
  replyMarkup?: Record<string, any>;
}

export async function sendTelegramMessage(
  chatId: number,
  text: string,
  options: SendOptions = {}
): Promise<void> {
  const chunks = chunkTelegramText(toTelegramPlainText(text));
  for (let i = 0; i < chunks.length; i++) {
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text: chunks[i],
      disable_web_page_preview: true,
      // Keyboard/buttons belong on the last chunk.
      ...(i === chunks.length - 1 && options.replyMarkup
        ? { reply_markup: options.replyMarkup }
        : {}),
    });
  }
}

export async function sendTelegramPhoto(chatId: number, png: Buffer, caption: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption.slice(0, 1024));
  form.append('photo', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'kasapp-receive.png');
  const r = await fetch(`${API_BASE}/bot${token}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Telegram sendPhoto failed (${r.status})`);
}
export async function answerTelegramCallback(callbackQueryId: string): Promise<void> {
  await callBotApi('answerCallbackQuery', { callback_query_id: callbackQueryId });
}

/** Inline menu shown after linking / on /start. Callback data maps in utils/telegram.ts. */
export const TELEGRAM_MENU_MARKUP = {
  inline_keyboard: [
    [{ text: '💰 Balance', callback_data: 'menu:balance' }, { text: '💸 Send KAS', callback_data: 'menu:send' }],
    [{ text: '📥 Receive', callback_data: 'menu:receive' }, { text: '🧾 History', callback_data: 'menu:history' }],
    [{ text: '📱 Bills', callback_data: 'menu:bills' }, { text: '🎟️ Vouchers', callback_data: 'menu:vouchers' }],
    [{ text: '👥 Recent People', callback_data: 'menu:recipients' }, { text: '🚀 Checklist', callback_data: 'menu:checklist' }],
    [{ text: '🎁 Invite Friends', callback_data: 'menu:referral' }, { text: '🏪 Sales', callback_data: 'menu:sales' }],
    [{ text: '🧾 Request Payment', callback_data: 'menu:charge' }, { text: '🔁 Subscriptions', callback_data: 'menu:subscriptions' }],
    [{ text: '⚙️ Settings', callback_data: 'menu:settings' }, { text: '🔀 Switch Role', callback_data: 'menu:switch' }],
    [{ text: '🆘 Support', callback_data: 'menu:support' }, { text: '❓ Help', callback_data: 'menu:help' }],
  ],
};

/** Reply keyboard asking the user to share their own phone number for linking. */
export const TELEGRAM_SHARE_CONTACT_MARKUP = {
  keyboard: [[{ text: '📱 Share my phone number', request_contact: true }]],
  one_time_keyboard: true,
  resize_keyboard: true,
};

export const TELEGRAM_REMOVE_KEYBOARD_MARKUP = { remove_keyboard: true };
