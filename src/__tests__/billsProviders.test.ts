import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MonnifyBills, VtungBills, ClubKonnectBills, idempotencyUuid, BillsHttp } from '../services/billsProviders';
import { resolveBillProviderName } from '../services/ops/billProvider';

function mockHttp(handlers: Array<(method: string, url: string, body: any, config: any) => any>) {
  const calls: Array<{ method: string; url: string; body: any; config: any }> = [];
  const client: BillsHttp = {
    async get(url, config) { calls.push({ method: 'get', url, body: undefined, config }); return { data: handlers[calls.length - 1]('get', url, undefined, config) }; },
    async post(url, body, config) { calls.push({ method: 'post', url, body, config }); return { data: handlers[calls.length - 1]('post', url, body, config) }; },
  };
  return { client, calls };
}

const base = { target: '08012345678', amountNaira: 1000, network: 'MTN', requestId: 'op-123' };

describe('bills adapters fail closed without credentials', () => {
  it('monnify / vtung / clubkonnect refuse with clear missing-env error', async () => {
    for (const adapter of [new MonnifyBills(undefined, {}), new VtungBills(undefined, {}), new ClubKonnectBills(undefined, {})]) {
      const result = await adapter.pay({ ...base, kind: 'airtime' });
      assert.equal(result.success, false);
      assert.equal(result.unknown, undefined);
      assert.match(result.message, /not configured/);
    }
  });

  it('BILL_PROVIDER env overrides, unset keeps legacy per-call provider', () => {
    const old = process.env.BILL_PROVIDER;
    delete process.env.BILL_PROVIDER;
    assert.equal(resolveBillProviderName({ provider: 'VTPASS' }), 'vtpass');
    assert.equal(resolveBillProviderName({ provider: 'FLUTTERWAVE' }), 'flutterwave');
    assert.equal(resolveBillProviderName({}), 'vtpass');
    process.env.BILL_PROVIDER = 'monnify';
    assert.equal(resolveBillProviderName({ provider: 'VTPASS' }), 'monnify');
    if (old === undefined) delete process.env.BILL_PROVIDER; else process.env.BILL_PROVIDER = old;
  });

  it('idempotency uuid is deterministic per operation', () => {
    assert.equal(idempotencyUuid('op-1'), idempotencyUuid('op-1'));
    assert.notEqual(idempotencyUuid('op-1'), idempotencyUuid('op-2'));
    assert.match(idempotencyUuid('op-1'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('Monnify adapter', () => {
  const env = { MONNIFY_API_KEY: 'key', MONNIFY_SECRET_KEY: 'secret' } as NodeJS.ProcessEnv;

  it('authenticates, validates, vends with validation reference', async () => {
    const { client, calls } = mockHttp([
      () => ({ responseBody: { accessToken: 'tok' } }),
      () => ({ requestSuccessful: true, responseBody: { vendInstruction: { requireValidationRef: true, validationReference: 'val-1' } } }),
      () => ({ responseBody: { accessToken: 'tok' } }),
      () => ({ responseBody: { vendStatus: 'SUCCESS', transactionReference: 'MNFY-1', token: '1234-5678' } }),
    ]);
    const result = await new MonnifyBills(client, env).pay({ ...base, kind: 'electricity', network: 'EEDC', target: '45012345678', variationCode: 'EEDC-PREPAID' });
    assert.equal(result.success, true);
    assert.equal(result.token, '1234-5678');
    assert.match(calls[0].url, /sandbox\.monnify\.com\/api\/v1\/auth\/login/);
    assert.match(calls[0].config.headers.Authorization, /^Basic /);
    const vend = calls[calls.length - 1];
    assert.match(vend.url, /\/vend$/);
    assert.deepEqual(vend.body, { productCode: 'EEDC-PREPAID', customerId: '45012345678', vendAmount: 1000, vendReference: 'op-123', validationReference: 'val-1' });
    assert.equal(vend.config.headers.Authorization, 'Bearer tok');
  });

  it('IN_PROGRESS is pending/unknown, never success; requery maps SUCCESS', async () => {
    const { client } = mockHttp([
      () => ({ responseBody: { accessToken: 'tok' } }),
      () => ({ requestSuccessful: true, responseBody: { vendInstruction: { requireValidationRef: false } } }),
      () => ({ responseBody: { accessToken: 'tok' } }),
      () => ({ responseBody: { vendStatus: 'IN_PROGRESS' } }),
    ]);
    const result = await new MonnifyBills(client, env).pay({ ...base, kind: 'airtime', variationCode: 'MTN-AIRTIME' });
    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.equal(result.unknown, true);

    const rq = mockHttp([
      () => ({ responseBody: { accessToken: 'tok' } }),
      () => ({ responseBody: { vendStatus: 'SUCCESS' } }),
    ]);
    assert.equal(await new MonnifyBills(rq.client, env).requery('op-123'), 'DELIVERED');
    assert.match(rq.calls[1].url, /requery\?vendReference=op-123/);
  });
});

describe('VTU.ng adapter', () => {
  const env = { VTUNG_API_KEY: 'vtu_sk_test_x' } as NodeJS.ProcessEnv;

  it('airtime: bearer + deterministic idempotency key, 201 processing is pending', async () => {
    const { client, calls } = mockHttp([
      () => ({ message: 'processing', transaction: { reference: 'BILL1', status: { value: 'processing' } } }),
    ]);
    const result = await new VtungBills(client, env).pay({ ...base, kind: 'airtime' });
    assert.equal(result.pending, true);
    assert.equal(result.unknown, true);
    assert.match(calls[0].url, /sandbox\.vtu\.ng\/v1\/bills\/airtime/);
    assert.equal(calls[0].config.headers.Authorization, 'Bearer vtu_sk_test_x');
    assert.equal(calls[0].config.headers['Idempotency-Key'], idempotencyUuid('op-123'));
    assert.deepEqual(calls[0].body, { network: 'mtn', phone: '08012345678', amount: 1000 });
  });

  it('electricity verifies meter first, completed returns token; requery by idempotency key', async () => {
    const { client, calls } = mockHttp([
      () => ({ verification: { customer_name: 'JOHN DOE' } }),
      () => ({ transaction: { reference: 'BILL2', status: { value: 'completed' }, metadata: { electricity_token: '1234 5678', electricity_units: '45.0' } } }),
    ]);
    const result = await new VtungBills(client, env).pay({ ...base, kind: 'electricity', network: 'Enugu Electric', target: '45012345678', amountNaira: 5000 });
    assert.equal(result.success, true);
    assert.equal(result.token, '1234 5678');
    assert.match(calls[0].url, /verify-meter/);
    assert.equal(calls[0].body.disco_slug, 'eedc');
    assert.equal(calls[1].body.disco_slug, 'eedc');

    const rq = mockHttp([() => ({ transaction: { status: { value: 'refunded' } } })]);
    assert.equal(await new VtungBills(rq.client, env).requery('op-123'), 'FAILED');
    assert.ok(rq.calls[0].url.includes(`/transactions/${idempotencyUuid('op-123')}?type=bill_payment`));
  });

  it('data without variation code resolves plan by amount, fails closed when none matches', async () => {
    const ok = mockHttp([
      () => ({ data: [{ variation_code: 'mtn-1gb-350', amount: 350 }] }),
      () => ({ transaction: { reference: 'BILL3', status: { value: 'completed' } } }),
    ]);
    const result = await new VtungBills(ok.client, env).pay({ ...base, kind: 'data', amountNaira: 350 });
    assert.equal(result.success, true);
    assert.equal(ok.calls[1].body.variation_code, 'mtn-1gb-350');

    const none = mockHttp([() => ({ data: [{ variation_code: 'mtn-1gb-350', amount: 350 }] })]);
    const failed = await new VtungBills(none.client, env).pay({ ...base, kind: 'data', amountNaira: 999 });
    assert.equal(failed.success, false);
    assert.match(failed.message, /no data plan/);
  });
});

describe('ClubKonnect adapter', () => {
  const env = { CLUBKONNECT_USER_ID: 'user1', CLUBKONNECT_API_KEY: 'key1' } as NodeJS.ProcessEnv;

  it('airtime GET shape with UserID/APIKey/RequestID, ORDER_COMPLETED succeeds', async () => {
    const { client, calls } = mockHttp([() => ({ status: 'ORDER_COMPLETED', statuscode: '100', orderid: 'CK1' })]);
    const result = await new ClubKonnectBills(client, env).pay({ ...base, kind: 'airtime' });
    assert.equal(result.success, true);
    assert.match(calls[0].url, /APIAirtimeV1\.asp\?/);
    assert.match(calls[0].url, /UserID=user1/);
    assert.match(calls[0].url, /MobileNetwork=01/);
    assert.match(calls[0].url, /RequestID=op-123/);
  });

  it('data/cable without variation code fail closed; requery maps failed', async () => {
    const adapter = new ClubKonnectBills(undefined, env);
    assert.equal((await adapter.pay({ ...base, kind: 'data' })).success, false);
    assert.equal((await adapter.pay({ ...base, kind: 'cable', network: 'DSTV', target: '1234567890' })).success, false);

    const rq = mockHttp([() => ({ status: 'ORDER_FAILED', statuscode: '101' })]);
    assert.equal(await new ClubKonnectBills(rq.client, env).requery('op-123'), 'FAILED');
    assert.match(rq.calls[0].url, /APIQueryV1\.asp/);
  });

  it('electricity verifies then vends, token surfaced', async () => {
    const { client, calls } = mockHttp([
      () => ({ status: 'CUSTOMER_VERIFIED', customername: 'JOHN DOE' }),
      () => ({ status: 'ORDER_COMPLETED', statuscode: '100', orderid: 'CK2', metertoken: '9876-5432', units: '30' }),
    ]);
    const result = await new ClubKonnectBills(client, env).pay({ ...base, kind: 'electricity', network: 'IKEDC', target: '45012345678', amountNaira: 5000, customerPhone: '08012345678' });
    assert.equal(result.success, true);
    assert.equal(result.token, '9876-5432');
    assert.match(calls[0].url, /APICustomerVerifyV1\.asp/);
    assert.match(calls[1].url, /APIElectricityV1\.asp/);
    assert.match(calls[1].url, /ElectricCompany=01/);
  });
});
