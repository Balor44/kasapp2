import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDotkName, isDotkName, encodeKaspaAddress, decodeSubnamePayee,
  resolveDotkName, dotkNamesForAddress, DOTK_REGISTRY_COVENANT_ID,
} from '../services/dotk.service';
import { confirmationSummary } from '../services/pilot.service';
import { helpText, whatsappMenu } from '../utils/menu';
import { naturalToCommand } from '../utils/telegram';

const OWNER = '40476b2257b2b8c0f1d688cf170edca9cafa6c591e6d7b836bc22641c3feac0f';
const ADDRESS = 'kaspa:qpqyw6ez27et3s8366yv79cwmj5u47nvty0x67urd0pzvswrl6kq7w4jkm8lh';

const ok = (data: any) => async () => ({ status: 200, data });
const parentPayload = (extra: any = {}) => ({
  name: 'alice', ownerType: 0, owner: OWNER, address: ADDRESS,
  registryCovenantId: DOTK_REGISTRY_COVENANT_ID, ...extra,
});
const subRecord = (scheme: number, payloadHex = OWNER) => ({
  opaque: '5821' + scheme.toString(16).padStart(2, '0') + payloadHex,
});

describe('dotk name parsing', () => {
  it('accepts alice.k and bob.alice.k, folds case', () => {
    assert.deepEqual(parseDotkName('Alice.K'), { display: 'alice.k', parent: 'alice', label: null });
    assert.deepEqual(parseDotkName('bob.alice.k'), { display: 'bob.alice.k', parent: 'alice', label: 'bob' });
    assert.equal(parseDotkName('pay.treasury.alice.k')?.label, 'pay.treasury');
  });
  it('rejects .kas, bare names, bad labels and k parts', () => {
    for (const bad of ['alice.kas', 'alice', '-alice.k', 'alice-.k', 'k.k', 'bob.k.k', '.k', 'al ice.k', 'alice.k.evil']) {
      assert.equal(isDotkName(bad), false, bad);
    }
  });
});

describe('dotk address encoding and subname payee decoding', () => {
  it('encodes the documented sample address', () => {
    assert.equal(encodeKaspaAddress(0, Buffer.from(OWNER, 'hex')), ADDRESS);
  });
  it('decodes schnorr, P2SH and ECDSA subname payees', () => {
    assert.equal(decodeSubnamePayee(subRecord(0x00)), ADDRESS);
    assert.match(decodeSubnamePayee(subRecord(0x03))!, /^kaspa:p/);
    assert.match(decodeSubnamePayee(subRecord(0x85))!, /^kaspa:q/);
    assert.notEqual(decodeSubnamePayee(subRecord(0x85)), decodeSubnamePayee(subRecord(0x86)));
  });
  it('fails closed on covenant scheme, zero payload, bad head and text records', () => {
    assert.equal(decodeSubnamePayee(subRecord(0x04)), null);
    assert.equal(decodeSubnamePayee(subRecord(0x00, '00'.repeat(32))), null);
    assert.equal(decodeSubnamePayee({ opaque: '5820' + '00' + OWNER }), null);
    assert.equal(decodeSubnamePayee(ADDRESS), null);
    assert.equal(decodeSubnamePayee(undefined), null);
  });
});

describe('dotk resolution (mocked API)', () => {
  it('resolves a bare .k name', async () => {
    const r = await resolveDotkName('alice.k', ok(parentPayload()));
    assert.deepEqual(r, { display: 'alice.k', address: ADDRESS, isSubname: false });
  });
  it('resolves a subname from the parent card, parent shown apart', async () => {
    const payload = parentPayload({ card: { live: true, records: { 'sub:bob': subRecord(0x03) } } });
    const r = await resolveDotkName('bob.alice.k', ok(payload));
    assert.equal(r?.isSubname, true);
    assert.equal(r?.parentAddress, ADDRESS);
    assert.match(r!.address, /^kaspa:p/);
  });
  it('fails closed on 404, registry mismatch, name mismatch, covenant owner, dead card, missing label', async () => {
    assert.equal(await resolveDotkName('alice.k', async () => ({ status: 404, data: { code: 'not_found' } })), null);
    assert.equal(await resolveDotkName('alice.k', ok(parentPayload({ registryCovenantId: 'ff'.repeat(32) }))), null);
    assert.equal(await resolveDotkName('alice.k', ok(parentPayload({ name: 'mallory' }))), null);
    assert.equal(await resolveDotkName('alice.k', ok(parentPayload({ ownerType: 4, address: undefined }))), null);
    assert.equal(await resolveDotkName('bob.alice.k', ok(parentPayload({ card: { live: false, records: { 'sub:bob': subRecord(0) } } }))), null);
    assert.equal(await resolveDotkName('bob.alice.k', ok(parentPayload({ card: { live: true, records: {} } }))), null);
    assert.equal(await resolveDotkName('alice.k', async () => { throw new Error('down'); }), null);
  });
  it('reverse lookup returns primary .k name first', async () => {
    const names = await dotkNamesForAddress(ADDRESS, ok({
      address: ADDRESS, names: ['hodl', 'alice'],
      cards: [{ name: 'alice', records: { primary: true } }],
      registryCovenantId: DOTK_REGISTRY_COVENANT_ID,
    }));
    assert.deepEqual(names, ['alice.k', 'hodl.k']);
    assert.deepEqual(await dotkNamesForAddress(ADDRESS, async () => ({ status: 404, data: {} })), []);
  });
});

describe('.k in confirmation, help and natural language', () => {
  const user: any = { phone: '+2348000000000', balanceSompi: '100000000000', pin: 'x' };
  it('pre-PIN summary shows name and resolved address', async () => {
    const s = await confirmationSummary(user, '/send alice.k 100', { resolvedAddress: ADDRESS });
    assert.match(s, /To: \*alice\.k\*/);
    assert.match(s, new RegExp('Resolved address: `' + ADDRESS + '`'));
    assert.match(s, /Transaction PIN/);
  });
  it('help and menu mention .k names', () => {
    assert.match(helpText('send'), /send alice\.k 150/);
    assert.match(helpText('send'), /bob\.alice\.k/);
    assert.match(helpText('main'), /\.k name/);
    const sendRow = whatsappMenu('main').flatMap((s) => s.rows).find((r) => r.id === 'menu_send');
    assert.match(sendRow!.description!, /\.k/);
  });
  it('natural send forms accept .k names', () => {
    assert.equal(naturalToCommand('send alice.k 150'), '/send alice.k 150');
    assert.equal(naturalToCommand('send 150 to bob.alice.k'), '/send bob.alice.k 150');
    assert.equal(naturalToCommand('send name.kas 150'), '/send name.kas 150');
  });
});
