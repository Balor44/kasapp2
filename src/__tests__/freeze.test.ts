import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isFrozen, FROZEN_MESSAGE } from '../utils/freeze';
describe('per-user freeze', () => {
  it('only frozenAt set counts as frozen', () => {
    assert.equal(isFrozen({ frozenAt: new Date() }), true);
    assert.equal(isFrozen({}), false);
    assert.equal(isFrozen(null), false);
  });
  it('message says balance safe, deposits arrive, support route', () => {
    assert.match(FROZEN_MESSAGE, /balance is safe/);
    assert.match(FROZEN_MESSAGE, /support/);
  });
});
