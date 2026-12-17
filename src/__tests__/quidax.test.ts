import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { QuidaxService, quidaxConfig } from '../services/quidax.service';

const enabled = { rampBaseUrl: 'https://ramp.test', rampPrivateKey: 'pk', coreBaseUrl: 'https://core.test', coreApiKey: 'ck', webhookSecret: 'whsec', enabled: true };

function mockClient(responses: any[]) {
  const calls: any[] = [];
  const next = async (method: string, url: string, body?: any, config?: any) => {
    calls.push({ method, url, body, config });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return { data: r };
  };
  return { calls, client: {
    get: (u: string, c?: any) => next('get', u, undefined, c),
    post: (u: string, b?: any, c?: any) => next('post', u, b, c),
    put: (u: string, b?: any, c?: any) => next('put', u, b, c),
  } };
}

test('fail closed when disabled or keys missing', async () => {
  const off = new QuidaxService({ ...enabled, enabled: false }, mockClient([]).client as any);
  assert.equal((await off.sellQuote('usdt', 'ngn', '10', 'trc20')).success, false);
  const noKey = new QuidaxService({ ...enabled, rampPrivateKey: undefined }, mockClient([]).client as any);
  const r = await noKey.initiateOnRamp({ merchantReference: 'r1', fromCurrency: 'ngn', toCurrency: 'usdt', fromAmount: '5000', customer: { email: 'a@b.c', firstName: 'A', lastName: 'B' }, walletAddress: 'Txyz', network: 'trc20' });
  assert.equal(r.success, false);
  assert.match(r.message, /QUIDAX_RAMP_PRIVATE_KEY/);
});

test('sell quote hits ramp endpoint with private key header', async () => {
  const m = mockClient([{ status: 'ok', data: { fee: '1.5' } }]);
  const svc = new QuidaxService(enabled, m.client as any);
  const r = await svc.sellQuote('usdt', 'ngn', '10', 'trc20');
  assert.equal(r.success, true);
  assert.match(m.calls[0].url, /purchase_quotes\/sell\?token=usdt&currency=ngn&token_amount=10&token_network=trc20/);
  assert.equal(m.calls[0].config.headers['x-private-key'], 'pk');
});

test('on-ramp initiate/confirm/requery shapes', async () => {
  const m = mockClient([
    { status: 'ok', message: 'initiated', data: { merchant_reference: 'r1', to_amount: '3.2' } },
    { status: 'ok', data: { account_number: '0123456789', amount_expected: '5021.5' } },
    { status: 'ok', data: { status: 'pending' } },
  ]);
  const svc = new QuidaxService(enabled, m.client as any);
  await svc.initiateOnRamp({ merchantReference: 'r1', fromCurrency: 'ngn', toCurrency: 'usdt', fromAmount: '5000', customer: { email: 'a@b.c', firstName: 'A', lastName: 'B' }, walletAddress: 'Txyz', network: 'trc20' });
  assert.equal(m.calls[0].body.merchant_reference, 'r1');
  assert.equal(m.calls[0].body.wallet_address.network, 'trc20');
  const conf = await svc.confirmOnRamp('r1');
  assert.equal(conf.data.amount_expected, '5021.5');
  assert.match(m.calls[1].url, /on_ramp_transactions\/r1\/confirm/);
  await svc.requeryOnRamp('r1');
  assert.match(m.calls[2].url, /on_ramp_transaction\/r1/);
});

test('core swap quotation uses bearer key', async () => {
  const m = mockClient([{ status: 'success', data: { id: 'q1' } }]);
  const svc = new QuidaxService(enabled, m.client as any);
  const r = await svc.createSwapQuotation('user-9', 'usdt', 'ngn', '25');
  assert.equal(r.success, true);
  assert.match(m.calls[0].url, /\/users\/user-9\/swap_quotation/);
  assert.equal(m.calls[0].config.headers.Authorization, 'Bearer ck');
});

test('network failure marks unknown, http error does not', async () => {
  const netErr: any = new Error('socket hang up');
  const m1 = mockClient([netErr]);
  const r1 = await new QuidaxService(enabled, m1.client as any).confirmOffRamp('r2');
  assert.equal(r1.unknown, true);
  const httpErr: any = new Error('bad'); httpErr.response = { status: 400, data: { message: 'Invalid amount' } };
  const m2 = mockClient([httpErr]);
  const r2 = await new QuidaxService(enabled, m2.client as any).confirmOffRamp('r2');
  assert.equal(r2.unknown, false);
  assert.match(r2.message, /Invalid amount/);
});

test('webhook signature verify', () => {
  const svc = new QuidaxService(enabled, mockClient([]).client as any);
  const body = JSON.stringify({ event: 'buy_transaction.successful' });
  const sig = crypto.createHmac('sha256', 'whsec').update(body).digest('hex');
  assert.equal(svc.verifyWebhook(body, sig), true);
  assert.equal(svc.verifyWebhook(body, 'sha256=' + sig), true);
  assert.equal(svc.verifyWebhook(body, 'deadbeef'), false);
  assert.equal(svc.verifyWebhook(body, undefined), false);
});

test('config defaults fail closed', () => {
  const cfg = quidaxConfig({} as any);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.rampPrivateKey, undefined);
});
