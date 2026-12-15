import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRoleConfirmReply,
  resolveRoleTarget,
  roleAlreadyMessage,
  roleConfirmPrompt,
  roleSwitchSuccess,
  settingsMessage,
} from '../utils/roleToggle';
import { callbackToCommand, isFinancialCommand } from '../utils/telegram';

describe('role toggle target resolution', () => {
  it('maps /merchant and /user regardless of current role', () => {
    assert.equal(resolveRoleTarget('/merchant', 'user'), 'merchant');
    assert.equal(resolveRoleTarget('/merchant', 'merchant'), 'merchant');
    assert.equal(resolveRoleTarget('/user', 'merchant'), 'user');
    assert.equal(resolveRoleTarget('/user', 'user'), 'user');
  });

  it('/switchrole flips both directions (menu tap parity)', () => {
    assert.equal(resolveRoleTarget('/switchrole', 'user'), 'merchant');
    assert.equal(resolveRoleTarget('/switchrole', 'merchant'), 'user');
    assert.equal(resolveRoleTarget('/switchrole', undefined), 'merchant');
  });

  it('ignores unrelated commands', () => {
    assert.equal(resolveRoleTarget('/balance', 'user'), null);
    assert.equal(resolveRoleTarget('merchant', 'user'), null);
  });
});

describe('role toggle confirmation', () => {
  it('only explicit YES confirms; NO/cancel aborts; anything else re-prompts', () => {
    for (const yes of ['YES', 'yes', ' y ', 'confirm']) {
      assert.equal(parseRoleConfirmReply(yes), 'yes', yes);
    }
    for (const no of ['NO', 'no', 'cancel', 'stop']) {
      assert.equal(parseRoleConfirmReply(no), 'no', no);
    }
    for (const other of ['maybe', '5000', '', 'charge 5000']) {
      assert.equal(parseRoleConfirmReply(other), 'other', other);
    }
  });

  it('upgrade prompt explains additive merchant mode and asks YES/NO', () => {
    const prompt = roleConfirmPrompt('merchant');
    assert.match(prompt, /Same wallet, balance and PIN/);
    assert.match(prompt, /charge 5000/);
    assert.match(prompt, /Reply \*YES\*/);
  });

  it('downgrade prompt warns pending payment requests stay payable until expiry', () => {
    const prompt = roleConfirmPrompt('user');
    assert.match(prompt, /pending payment requests/i);
    assert.match(prompt, /stay payable until they expire/);
    assert.match(prompt, /Reply \*YES\*/);
    assert.match(roleSwitchSuccess('user'), /stay payable until they expire/);
  });

  it('success and already messages cover both directions', () => {
    assert.match(roleSwitchSuccess('merchant'), /Merchant mode is on/);
    assert.match(roleSwitchSuccess('merchant'), /\/user/);
    assert.match(roleSwitchSuccess('user'), /back to a user account/);
    assert.match(roleSwitchSuccess('user'), /\/merchant/);
    assert.match(roleAlreadyMessage('merchant'), /already a merchant/);
    assert.match(roleAlreadyMessage('user'), /already on a user account/);
  });

  it('settings shows current type and the switch command', () => {
    assert.match(settingsMessage('user'), /Account type: \*👤 User\*/);
    assert.match(settingsMessage('user'), /\/merchant/);
    assert.match(settingsMessage('merchant'), /Account type: \*🏪 Merchant\*/);
    assert.match(settingsMessage('merchant'), /\/user/);
    assert.match(settingsMessage(undefined), /👤 User/);
  });
});

describe('channel parity', () => {
  it('Telegram menu buttons map to the same core commands WhatsApp sends', () => {
    assert.equal(callbackToCommand('menu:switch'), '/switchrole');
    assert.equal(callbackToCommand('menu:settings'), '/settings');
  });

  it('role commands are not money-out (no PIN gate, limits or kill switch)', () => {
    for (const cmd of ['/merchant', '/user', '/switchrole', '/settings']) {
      assert.equal(isFinancialCommand(cmd), false, cmd);
    }
  });
});
