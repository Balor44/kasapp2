import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  callbackToCommand,
  chunkTelegramText,
  isFinancialCommand,
  naturalToCommand,
  normalizeTelegramCommand,
  parseTelegramUpdate,
  toTelegramPlainText,
  verifyTelegramSecret,
} from '../utils/telegram';
import {
  consumeLinkCodeWithStore,
  createLinkCodeWithStore,
  formatLinkCode,
  generateLinkCode,
  normalizeLinkCode,
  LinkCodeStore,
} from '../utils/telegramLink';

describe('verifyTelegramSecret', () => {
  it('accepts the exact secret and rejects everything else', () => {
    assert.equal(verifyTelegramSecret('s3cret-value', 's3cret-value'), true);
    assert.equal(verifyTelegramSecret('wrong-value!', 's3cret-value'), false);
    assert.equal(verifyTelegramSecret('short', 's3cret-value'), false);
    assert.equal(verifyTelegramSecret(undefined, 's3cret-value'), false);
    assert.equal(verifyTelegramSecret('s3cret-value', undefined), false);
    assert.equal(verifyTelegramSecret('s3cret-value', ''), false);
    assert.equal(verifyTelegramSecret('', ''), false);
  });
});

describe('parseTelegramUpdate', () => {
  it('parses a private text message', () => {
    const incoming = parseTelegramUpdate({
      update_id: 42,
      message: {
        chat: { id: 111, type: 'private' },
        from: { id: 222, username: 'balor', is_bot: false },
        text: '/balance',
      },
    });
    assert.deepEqual(incoming, {
      updateId: 42,
      chatId: 111,
      chatType: 'private',
      telegramId: '222',
      username: 'balor',
      isBot: false,
      text: '/balance',
      contact: undefined,
    });
  });

  it('parses a callback query and a shared contact', () => {
    const callback = parseTelegramUpdate({
      update_id: 43,
      callback_query: {
        id: 'cb1',
        from: { id: 222 },
        message: { chat: { id: 111, type: 'private' } },
        data: 'menu:balance',
      },
    });
    assert.equal(callback?.callbackData, 'menu:balance');
    assert.equal(callback?.callbackQueryId, 'cb1');
    assert.equal(callback?.telegramId, '222');

    const contact = parseTelegramUpdate({
      message: {
        chat: { id: 111, type: 'private' },
        from: { id: 222 },
        contact: { phone_number: '+2348012345678', user_id: 222 },
      },
    });
    assert.deepEqual(contact?.contact, { phoneNumber: '+2348012345678', userId: 222 });
  });

  it('rejects unusable updates', () => {
    assert.equal(parseTelegramUpdate(null), null);
    assert.equal(parseTelegramUpdate({}), null);
    assert.equal(parseTelegramUpdate({ message: { text: 'hi' } }), null);
    assert.equal(parseTelegramUpdate({ edited_message: { chat: { id: 1 }, from: { id: 2 } } }), null);
  });
});

describe('command routing', () => {
  it('normalises slash commands and strips the bot suffix', () => {
    assert.equal(normalizeTelegramCommand('/balance@KasappBot'), '/balance');
    assert.equal(normalizeTelegramCommand('/redeem KASP-AAAA-BBBB'), '/redeem KASP-AAAA-BBBB');
    assert.equal(normalizeTelegramCommand('  /HELP bills '), '/help bills');
    assert.equal(normalizeTelegramCommand('balance'), null);
  });

  it('maps inline buttons to core commands', () => {
    assert.equal(callbackToCommand('menu:balance'), '/balance');
    assert.equal(callbackToCommand('menu:bills'), '/help bills');
    assert.equal(callbackToCommand('menu:unknown'), null);
    assert.equal(callbackToCommand(undefined), null);
  });

  it('gates money-out commands behind the PIN, not credits or reads', () => {
    for (const cmd of ['/send 08012345678 10', '/voucher 50', '/airtime MTN 08012345678 1000', '/data MTN 08012345678 1000', '/electricity IKEDC 123 5000', '/cable DSTV 123 8500', '/water LWC 123 2000']) {
      assert.equal(isFinancialCommand(cmd), true, cmd);
    }
    for (const cmd of ['/balance', '/help', '/redeem KASP-AAAA', '/export', '/setpin 1234', '/linktelegram']) {
      assert.equal(isFinancialCommand(cmd), false, cmd);
    }
  });

  it('converts deterministic natural language to gated slash commands', () => {
    assert.equal(naturalToCommand('airtime MTN 08012345678 1000'), '/airtime MTN 08012345678 1000');
    assert.equal(naturalToCommand('buy data glo 08012345678 500'), '/data GLO 08012345678 500');
    assert.equal(naturalToCommand('send 08012345678 10'), '/send 08012345678 10');
    assert.equal(naturalToCommand('send 10 kas to kaspa:qqabc'), '/send kaspa:qqabc 10');
    assert.equal(naturalToCommand('voucher 50'), '/voucher 50');
    assert.equal(naturalToCommand('pay electricity IKEDC 1234567890 5000'), '/electricity IKEDC 1234567890 5000');
    // Free text is left for the AI parser, never silently executed.
    assert.equal(naturalToCommand('please send some kas to my brother'), null);
    assert.equal(naturalToCommand('hello'), null);
  });
});

describe('reply formatting', () => {
  it('strips WhatsApp markdown for plain-text Telegram sends', () => {
    assert.equal(
      toTelegramPlainText('💰 *Live Wallet Balance*\nAddress: `kaspa:qq123`\n_Type help_'),
      '💰 Live Wallet Balance\nAddress: kaspa:qq123\nType help'
    );
    // Underscores inside a word (addresses, ids) survive.
    assert.equal(toTelegramPlainText('id user_123 ok'), 'id user_123 ok');
  });

  it('chunks long replies at line breaks', () => {
    assert.deepEqual(chunkTelegramText('short'), ['short']);
    const long = 'a'.repeat(3000) + '\n' + 'b'.repeat(3000);
    const chunks = chunkTelegramText(long);
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every((c) => c.length <= 4096));
    assert.equal(chunks.join('\n'), long);
  });
});

function memoryStore(): LinkCodeStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    async set(key, value) { entries.set(key, value); },
    async getDel(key) {
      const value = entries.get(key) ?? null;
      entries.delete(key);
      return value;
    },
  };
}

describe('telegram link codes', () => {
  it('generates unambiguous 8-character codes', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateLinkCode();
      assert.equal(code.length, 8);
      assert.ok(!/[01ILO]/.test(code), code);
    }
    assert.equal(formatLinkCode('ABCDEFGH'), 'ABCD-EFGH');
  });

  it('normalises user input and rejects malformed codes', () => {
    assert.equal(normalizeLinkCode('abcd-efgh'), 'ABCDEFGH');
    assert.equal(normalizeLinkCode('ABCD EFGH'), 'ABCDEFGH');
    assert.equal(normalizeLinkCode('ABC'), null);
    assert.equal(normalizeLinkCode('ABCD-EFG0'), null);
    assert.equal(normalizeLinkCode(''), null);
  });

  it('stores only a hash, resolves once, then burns the code', async () => {
    const store = memoryStore();
    const displayed = await createLinkCodeWithStore('+2348012345678', store);
    assert.match(displayed, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    // The raw code never appears in the store key or value.
    for (const [key, value] of store.entries) {
      assert.ok(!key.includes(displayed.replace('-', '')), key);
      assert.equal(value, '+2348012345678');
    }
    assert.equal(await consumeLinkCodeWithStore(displayed.toLowerCase(), store), '+2348012345678');
    assert.equal(await consumeLinkCodeWithStore(displayed, store), null);
    assert.equal(await consumeLinkCodeWithStore('ZZZZ-ZZZZ', store), null);
  });
});

import { validateEnvironment } from '../utils/envCheck';

describe('telegram env configuration', () => {
  const base = {
    ENCRYPTION_KEY: 'a'.repeat(64),
    MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/kasapp',
    KASPA_NETWORK: 'mainnet',
  };

  it('is fine with the adapter off, and errors when half-configured', () => {
    assert.ok(!validateEnvironment(base).errors.some((e) => e.includes('TELEGRAM')));
    assert.ok(
      validateEnvironment({ ...base, TELEGRAM_BOT_TOKEN: '123456:real-looking-token' })
        .errors.some((e) => e.includes('must be set together'))
    );
    assert.ok(
      validateEnvironment({ ...base, TELEGRAM_WEBHOOK_SECRET: 'b'.repeat(64) })
        .errors.some((e) => e.includes('must be set together'))
    );
  });

  it('rejects placeholders and accepts a complete pair', () => {
    const placeholder = validateEnvironment({
      ...base,
      TELEGRAM_BOT_TOKEN: 'change_me_botfather_token',
      TELEGRAM_WEBHOOK_SECRET: 'change_me_generate_with_openssl_rand_hex_32',
    });
    assert.ok(placeholder.errors.some((e) => e.includes('TELEGRAM_BOT_TOKEN')));
    assert.ok(placeholder.errors.some((e) => e.includes('TELEGRAM_WEBHOOK_SECRET')));

    const complete = validateEnvironment({
      ...base,
      TELEGRAM_BOT_TOKEN: '123456:real-looking-token',
      TELEGRAM_WEBHOOK_SECRET: 'b'.repeat(64),
    });
    assert.ok(!complete.errors.some((e) => e.includes('TELEGRAM')));
  });
});
