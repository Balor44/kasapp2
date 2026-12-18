import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminCommandNeedsPin, sanitizeAuditDetails, ADMIN_PIN_REQUIRED_MESSAGE } from '../utils/adminCommands';

describe('admin PIN gate', () => {
  it('withdraw and sweep need PIN, read-only/pause do not', () => {
    assert.equal(adminCommandNeedsPin('/admin withdraw kaspa:qq 10'), true);
    assert.equal(adminCommandNeedsPin('/admin sweep 10'), true);
    assert.equal(adminCommandNeedsPin('/admin stats'), false);
    assert.equal(adminCommandNeedsPin('/admin pause'), false);
    assert.equal(adminCommandNeedsPin('/send kaspa:qq 10'), false);
    assert.match(ADMIN_PIN_REQUIRED_MESSAGE, /Nothing has moved/);
  });
  it('audit details strip secret-shaped keys and stringify bigint', () => {
    assert.deepEqual(sanitizeAuditDetails({ pin: '4921', seedPhrase: 'x', amountSompi: 10n, status: 'DONE' }),
      { amountSompi: '10', status: 'DONE' });
  });
});
