import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isWeakPin, hashVoucherCode, voucherCodeLookup, moneyOutPausedByEnv, newTxRef, isMoneyCommand } from '../utils/security';
import { kasForNaira } from '../utils/price';

describe('weak PIN rejection', () => {
  it('rejects sequences, repeats and malformed PINs', () => {
    for (const pin of ['1234', '4321', '1111', '0000', '123456', '654321', '12', 'abcd', '1234567']) {
      assert.equal(isWeakPin(pin), true, pin);
    }
  });
  it('accepts non-obvious PINs', () => {
    for (const pin of ['4921', '739148', '2084']) assert.equal(isWeakPin(pin), false, pin);
  });
});

describe('voucher code hashing', () => {
  it('stores only a SHA-256 hash, lookup covers hash + legacy plaintext', () => {
    const code = 'KASP-ABCD-EFGH-JKMN-PQRS';
    const hash = hashVoucherCode(code);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.ok(!hash.includes('ABCD'));
    assert.deepEqual(voucherCodeLookup(code.toLowerCase()).code.$in, [hash, code]);
  });
});

describe('tx_ref and kill switch env', () => {
  it('tx_ref is crypto-random and unique', () => {
    const refs = new Set(Array.from({ length: 100 }, () => newTxRef()));
    assert.equal(refs.size, 100);
    assert.match([...refs][0], /^KASAPP-[0-9a-f]{32}$/);
  });
  it('MONEY_OUT_PAUSED parses truthy values only', () => {
    assert.equal(moneyOutPausedByEnv({ MONEY_OUT_PAUSED: '1' }), true);
    assert.equal(moneyOutPausedByEnv({ MONEY_OUT_PAUSED: 'true' }), true);
    assert.equal(moneyOutPausedByEnv({ MONEY_OUT_PAUSED: '0' }), false);
    assert.equal(moneyOutPausedByEnv({}), false);
  });
});

describe('naira margin direction', () => {
  it('user pays ~5% MORE KAS than spot, operator is not subsidising', () => {
    // ₦5,000 at ₦50/KAS = 100 KAS spot; with 5% margin the user pays 105 KAS.
    assert.equal(kasForNaira(5000, 50), 105);
    assert.ok(kasForNaira(5000, 50) > 5000 / 50);
  });
});

describe('money command classification', () => {
  it('gates every money-out slash command', () => {
    for (const cmd of ['/send kaspa:qq 10', '/voucher 50', '/airtime MTN 0801 1000', '/data MTN 0801 1000', '/electricity IKEDC 123 5000', '/cable DSTV 123 5000', '/water XYZ 123 1000']) {
      assert.equal(isMoneyCommand(cmd), true, cmd);
    }
  });
  it('does not gate read-only commands', () => {
    for (const cmd of ['/balance', '/help', '/export', '/setpin 4921', '/redeem KASP-AAAA-BBBB-CCCC-DDDD', 'hello']) {
      assert.equal(isMoneyCommand(cmd), false, cmd);
    }
  });
});
