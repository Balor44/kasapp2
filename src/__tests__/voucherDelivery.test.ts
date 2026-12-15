import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { newRevealToken, hashRevealToken, revealTokenMatches, encryptVoucherCode, decryptVoucherCode, decideReveal } from '../services/voucherDelivery';
import { getPaymentProvider, knownProviders, ProviderNotConfiguredError } from '../services/paymentProviders';

describe('voucher one-time delivery', () => {
  it('reveal token is random, hashed, timing-safe matched', () => {
    const a = newRevealToken(); const b = newRevealToken();
    assert.notEqual(a, b); assert.equal(a.length, 64);
    assert.equal(revealTokenMatches(a, hashRevealToken(a)), true);
    assert.equal(revealTokenMatches(b, hashRevealToken(a)), false);
    assert.equal(revealTokenMatches(undefined, hashRevealToken(a)), false);
  });
  it('code encrypts at rest and decrypts once with the key', () => {
    const enc = encryptVoucherCode('KASP-AAAA-BBBB-CCCC-DDDD', 'test-key');
    assert.ok(!enc.includes('KASP'));
    assert.equal(decryptVoucherCode(enc, 'test-key'), 'KASP-AAAA-BBBB-CCCC-DDDD');
    assert.throws(() => decryptVoucherCode(enc, 'wrong-key'));
  });
  it('reveal gate: paid + valid token + unexpired only, exactly once', () => {
    const token = newRevealToken();
    const base: any = { status: 'PAID', revealTokenHash: hashRevealToken(token), encryptedCode: 'x:y:z', expiresAt: new Date(Date.now() + 60000) };
    assert.deepEqual(decideReveal(base, token), { ok: true });
    assert.equal((decideReveal(base, 'nope') as any).reason, 'bad_token');
    assert.equal((decideReveal({ ...base, status: 'PENDING' }, token) as any).reason, 'not_paid');
    assert.equal((decideReveal({ ...base, revealedAt: new Date() }, token) as any).reason, 'already_revealed');
    assert.equal((decideReveal({ ...base, deliveredAt: new Date() }, token) as any).reason, 'already_revealed');
    assert.equal((decideReveal({ ...base, expiresAt: new Date(Date.now() - 1) }, token) as any).reason, 'expired');
  });
});

describe('payment provider adapter', () => {
  it('registry knows paystack/lenco, rejects unknown', () => {
    assert.deepEqual(knownProviders().sort(), ['lenco', 'paystack']);
    assert.equal(getPaymentProvider('lenco').name, 'lenco');
    assert.throws(() => getPaymentProvider('nope'), ProviderNotConfiguredError);
  });
  it('lenco stub refuses without credentials instead of inventing an API', async () => {
    delete process.env.LENCO_API_KEY; delete process.env.LENCO_WEBHOOK_SECRET;
    assert.equal(getPaymentProvider('lenco').configured(), false);
    await assert.rejects(
      () => getPaymentProvider('lenco').initialize({ email: 'a@b.c', phone: '234', amountNaira: 5000, txRef: 'R', redirectUrl: 'https://x' }),
      ProviderNotConfiguredError
    );
  });
});
