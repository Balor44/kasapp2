import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { whatsappMenu, WHATSAPP_MENU_ACTIONS, naturalAlias, helpText } from '../utils/menu';
import { callbackToCommand } from '../utils/telegram';
import { TELEGRAM_MENU_MARKUP } from '../services/telegram.service';

describe('WhatsApp menu catalog', () => {
  for (const menu of ['main', 'bills', 'vouchers', 'more'] as const) it(`${menu} respects Meta list limits`, () => {
    for (const role of ['user', 'merchant']) {
      const sections = whatsappMenu(menu, role);
      const rows = sections.flatMap((s) => s.rows);
      assert.ok(rows.length <= 10);
      assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
      for (const s of sections) assert.ok(s.title.length <= 24);
      for (const r of rows) {
        assert.ok(r.title.length <= 24);
        assert.ok((r.description || '').length <= 72);
        assert.ok(WHATSAPP_MENU_ACTIONS[r.id]);
      }
    }
  });

  it('every feature is reachable by tapping', () => {
    const ids = (['main', 'bills', 'vouchers', 'more'] as const)
      .flatMap((m) => [...whatsappMenu(m, 'user'), ...whatsappMenu(m, 'merchant')])
      .flatMap((s) => s.rows.map((r) => r.id));
    for (const id of ['menu_wallet','menu_send','menu_deposit','menu_history','menu_recipients','menu_airtime','menu_data','menu_electricity','menu_tv','menu_water','menu_subscriptions','menu_redeem','menu_create_voucher','menu_checklist','menu_referral','menu_sales','menu_charge','menu_settings','menu_switch_role','menu_phrase','menu_link_telegram','menu_status','menu_support','menu_help']) {
      assert.ok(ids.includes(id), id);
    }
  });
});

describe('natural language aliases (no slash needed)', () => {
  const cases: Array<[string, string]> = [
    ['history', '/history'], ['my checklist', '/checklist'], ['receive', '/receive'],
    ['recent people', '/recipients'], ['invite friends', '/referral'], ['my sales', '/sales'],
    ['settings', '/settings'], ['switch role', '/switchrole'], ['become merchant', '/merchant'],
    ['support', '/support'], ['link telegram', '/linktelegram'], ['secret phrase', '/export'],
    ['balance', '/balance'], ['help', '/help'],
  ];
  for (const [text, command] of cases) it(`${text} -> ${command}`, () => {
    assert.deepEqual(naturalAlias(text), { kind: 'command', command });
  });
  it('menu and bills open submenus', () => {
    assert.deepEqual(naturalAlias('menu'), { kind: 'submenu', menu: 'main' });
    assert.deepEqual(naturalAlias('bills'), { kind: 'submenu', menu: 'bills' });
    assert.deepEqual(naturalAlias('vouchers'), { kind: 'submenu', menu: 'vouchers' });
  });
  it('unknown text falls through to AI', () => {
    assert.equal(naturalAlias('how are you today'), null);
  });
});

describe('help contains all features', () => {
  it('main help is organised and complete', () => {
    const help = helpText('main');
    for (const word of ['balance','receive','history','recent people','checklist','send','bills','airtime','data','electricity','cable','water','subscriptions','vouchers','redeem','merchant','settings','switch role','charge','sales','invite friends','support','status','link telegram','secret phrase']) {
      assert.ok(help.toLowerCase().includes(word), word);
    }
    assert.ok(help.length < 4096);
  });
  for (const topic of ['send','bills','vouchers','wallet','merchant','more']) it(`topic ${topic} exists`, () => {
    assert.ok(helpText(topic).length > 50);
  });
});

describe('Telegram buttons cover all features', () => {
  it('every button maps to a command', () => {
    const buttons = TELEGRAM_MENU_MARKUP.inline_keyboard.flat();
    assert.ok(buttons.length >= 16);
    for (const b of buttons) assert.ok(callbackToCommand(b.callback_data), b.callback_data);
  });
});
