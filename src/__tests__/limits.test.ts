import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkLimits, readLimits } from '../services/limits';

describe('send limits', () => {
  const limits = readLimits({ MAX_SEND_KAS_PER_TX: '100', MAX_SEND_KAS_PER_DAY: '250' });
  it('allows within limits', () => assert.equal(checkLimits(10_000_000_000n, 0n, limits).ok, true));
  it('blocks above the per transaction limit', () => {
    const r = checkLimits(10_000_000_001n, 0n, limits);
    assert.equal(r.ok, false);
    assert.equal((r as any).reason, 'PER_TX');
  });
  it('blocks when the day total would be exceeded', () => {
    const r = checkLimits(5_000_000_000n, 21_000_000_000n, limits);
    assert.equal((r as any).reason, 'PER_DAY');
  });
  it('allows exactly the day limit', () => assert.equal(checkLimits(5_000_000_000n, 20_000_000_000n, limits).ok, true));
  it('unset or invalid falls back to established defaults (10000/tx, 25000/day), never unlimited', () => {
    const defaults = readLimits({});
    assert.equal(defaults.perTxSompi, 1_000_000_000_000n);
    assert.equal(defaults.perDaySompi, 2_500_000_000_000n);
    assert.equal(checkLimits(10n ** 15n, 0n, defaults).ok, false);
    assert.equal(readLimits({ MAX_SEND_KAS_PER_TX: 'abc' }).perTxSompi, 1_000_000_000_000n);
  });
});

import { effectiveLimits } from '../services/limits';
describe('new-account cooling caps', () => {
  const now = Date.now();
  it('new account gets 2500/5000 defaults for the first 72 hours', () => {
    const eff = effectiveLimits({ createdAt: new Date(now - 3600_000) }, {}, now);
    assert.equal(eff.newAccount, true);
    assert.equal(eff.perTxSompi, 250_000_000_000n);
    assert.equal(eff.perDaySompi, 500_000_000_000n);
  });
  it('existing and legacy accounts unaffected', () => {
    assert.equal(effectiveLimits({ createdAt: new Date(now - 73 * 3600_000) }, {}, now).perDaySompi, 2_500_000_000_000n);
    assert.equal(effectiveLimits({}, {}, now).newAccount, false);
    assert.equal(effectiveLimits(null, {}, now).perTxSompi, 1_000_000_000_000n);
  });
  it('env configures, invalid falls back, never loosens past normal', () => {
    const eff = effectiveLimits({ createdAt: new Date(now) }, { NEW_ACCOUNT_MAX_KAS_PER_DAY: '5', NEW_ACCOUNT_MAX_KAS_PER_TX: '99999' }, now);
    assert.equal(eff.perDaySompi, 500_000_000n);
    assert.equal(eff.perTxSompi, 1_000_000_000_000n);
    assert.equal(effectiveLimits({ createdAt: new Date(now) }, { NEW_ACCOUNT_MAX_KAS_PER_DAY: 'abc' }, now).perDaySompi, 500_000_000_000n);
  });
});
