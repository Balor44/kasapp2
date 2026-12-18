import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { detectProbeSignals, probeDigestSection, readProbeThresholds } from '../utils/probeDetect';
const now = Date.now();
const t = readProbeThresholds({});
const op = (senderId: string, toAddress: string, ageH = 200) => ({
  senderId, toAddress, amountSompi: 100n, createdAt: now - 3600_000,
  senderCreatedAt: now - ageH * 3600_000,
});
describe('probe/ring detection', () => {
  it('quiet when normal', () => {
    assert.equal(detectProbeSignals([op('a','kaspa:x'), op('b','kaspa:y')], t, now).length, 0);
    assert.match(probeDigestSection([]), /no ring signals/);
  });
  it('many senders one destination fires at threshold', () => {
    const ops = ['a','b','c','d','e'].map(id => op(id, 'kaspa:ring'));
    const s = detectProbeSignals(ops, t, now);
    assert.equal(s.length, 1); assert.equal(s[0].kind, 'MANY_SENDERS_ONE_DESTINATION');
  });
  it('rapid new-account outflows fire, old accounts do not', () => {
    const ops = ['a','b','c'].map((id,i) => op(id, 'kaspa:d'+i, 2));
    assert.equal(detectProbeSignals(ops, t, now)[0].kind, 'RAPID_NEW_ACCOUNT_OUTFLOWS');
    assert.equal(detectProbeSignals(ops.map(o=>({...o, senderCreatedAt: now-200*3600_000})), t, now).length, 0);
  });
  it('old ops outside window ignored; thresholds configurable', () => {
    const ops = ['a','b','c','d','e'].map(id => ({...op(id,'kaspa:ring'), createdAt: now-48*3600_000}));
    assert.equal(detectProbeSignals(ops, t, now).length, 0);
    assert.equal(readProbeThresholds({PROBE_MANY_SENDERS_THRESHOLD:'2'}).manySenders, 2);
  });
});
