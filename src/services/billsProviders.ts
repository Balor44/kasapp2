import axios from 'axios';
import crypto from 'crypto';

/**
 * Bills provider adapters: Monnify, VTU.ng, ClubKonnect.
 *
 * Same pattern as voucher routing (paymentProviders.ts): selectable by env
 * (BILL_PROVIDER), fail closed when credentials are absent, never fake a
 * success. None of these is live yet (2026-12-16): Monnify enquiry and
 * VTU.ng chase sent that day, ClubKonnect not yet signed up. Defaults point
 * at sandbox hosts where the provider offers one, so flipping BILL_PROVIDER
 * without setting a live base URL cannot spend real money.
 *
 * Result shape mirrors BillPayResponse: success / unknown (outcome may have
 * happened, never refund) / pending (accepted, still processing).
 */

export interface BillsHttp {
  get(url: string, config?: any): Promise<{ data: any; status?: number }>;
  post(url: string, body?: any, config?: any): Promise<{ data: any; status?: number }>;
}

export interface BillInput {
  kind: string; // airtime | data | electricity | cable | water
  target: string; // phone / meter / smartcard
  amountNaira: number;
  network?: string; // MTN, IKEDC, DSTV, ...
  variationCode?: string; // data plan / bouquet / Monnify productCode
  customerPhone?: string;
  requestId: string; // stable operation id: retries must never buy twice
}

export interface BillResult {
  success: boolean;
  unknown?: boolean;
  pending?: boolean;
  message: string;
  reference?: string;
  token?: string;
  units?: string;
}

const http: BillsHttp = axios as unknown as BillsHttp;
const TIMEOUT = 20000;

function notConfigured(provider: string, missing: string[]): BillResult {
  return { success: false, message: `Bills provider "${provider}" is not configured (missing: ${missing.join(', ')})` };
}

function networkSlug(network = ''): string {
  const n = network.toLowerCase();
  if (n.includes('mtn')) return 'mtn';
  if (n.includes('airtel')) return 'airtel';
  if (n.includes('glo')) return 'glo';
  if (n.includes('9mobile') || n.includes('etisalat') || n.includes('t2')) return 't2mobile';
  if (n.includes('smile')) return 'smile';
  return n;
}

function discoSlug(network = ''): string {
  const n = network.toLowerCase();
  const map: Record<string, string> = {
    ikeja: 'ikedc', ikedc: 'ikedc', eko: 'ekedc', ekedc: 'ekedc', abuja: 'aedc', aedc: 'aedc',
    kano: 'kedco', kedco: 'kedco', 'port harcourt': 'phed', phed: 'phed', ibadan: 'ibedc', ibedc: 'ibedc',
    enugu: 'eedc', eedc: 'eedc', kaduna: 'kaedco', kaedco: 'kaedco', jos: 'jed', jed: 'jed',
    benin: 'bedc', bedc: 'bedc', yola: 'yedc', yedc: 'yedc', aba: 'abedc', abedc: 'abedc',
  };
  for (const [k, v] of Object.entries(map)) if (n.includes(k)) return v;
  return n;
}

/** Deterministic UUID-shaped idempotency key from the stable operation id. */
export function idempotencyUuid(requestId: string): string {
  const h = crypto.createHash('sha256').update(requestId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---------------------------------------------------------------------------
// Monnify (developers.monnify.com/docs/bills-payment)
// Auth: POST /api/v1/auth/login, Basic base64(apiKey:secretKey) -> Bearer.
// Flow: categories -> billers -> products -> validate customer -> vend ->
// requery. Exact bills path segment is not in the public guide, so it is
// configurable (MONNIFY_BILLS_PATH) and must be confirmed against the API
// reference / dashboard at onboarding before live use.
// ---------------------------------------------------------------------------

export class MonnifyBills {
  readonly name = 'monnify';
  constructor(private client: BillsHttp = http, private env: NodeJS.ProcessEnv = process.env) {}

  private base() { return (this.env.MONNIFY_BASE_URL || 'https://sandbox.monnify.com').replace(/\/$/, ''); }
  private path() { return this.env.MONNIFY_BILLS_PATH || '/api/v1/bills-payment'; }
  missing(): string[] {
    return ['MONNIFY_API_KEY', 'MONNIFY_SECRET_KEY'].filter((k) => !this.env[k]);
  }
  configured(): boolean { return this.missing().length === 0; }

  private async token(): Promise<string> {
    const creds = Buffer.from(`${this.env.MONNIFY_API_KEY}:${this.env.MONNIFY_SECRET_KEY}`).toString('base64');
    const res = await this.client.post(`${this.base()}/api/v1/auth/login`, {}, {
      headers: { Authorization: `Basic ${creds}` }, timeout: TIMEOUT,
    });
    const token = res.data?.responseBody?.accessToken;
    if (!token) throw new Error('Monnify auth failed');
    return token;
  }

  private async call(method: 'get' | 'post', suffix: string, body?: any): Promise<any> {
    const token = await this.token();
    const url = `${this.base()}${this.path()}${suffix}`;
    const config = { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: TIMEOUT };
    const res = method === 'get' ? await this.client.get(url, config) : await this.client.post(url, body, config);
    return res.data;
  }

  /** variationCode wins, then MONNIFY_PRODUCT_CODES JSON map, then discovery. */
  async resolveProductCode(input: BillInput): Promise<string | null> {
    if (input.variationCode) return input.variationCode;
    try {
      const map = JSON.parse(this.env.MONNIFY_PRODUCT_CODES || '{}');
      const hit = map[`${input.kind}:${(input.network || '').toLowerCase()}`] || map[input.kind];
      if (hit) return String(hit);
    } catch { /* malformed map: fall through to discovery */ }
    const category = { airtime: 'AIRTIME', data: 'DATA', electricity: 'ELECTRICITY', cable: 'CABLE_TV' }[input.kind];
    if (!category) return null;
    const billers = await this.call('get', `/billers?categoryCode=${category}`);
    const list: any[] = billers?.responseBody || billers?.data || [];
    const want = (input.network || '').toLowerCase();
    const biller = list.find((b) => String(b.billerName || b.name || '').toLowerCase().includes(want))
      || list.find((b) => String(b.billerCode || '').toLowerCase().includes(want));
    if (!biller?.billerCode) return null;
    const products = await this.call('get', `/products?billerCode=${encodeURIComponent(biller.billerCode)}`);
    const plist: any[] = products?.responseBody || products?.data || [];
    const priced = plist.find((p) => Number(p.amount ?? p.price) === input.amountNaira);
    return (priced || plist[0])?.productCode || null;
  }

  async pay(input: BillInput): Promise<BillResult> {
    if (!this.configured()) return notConfigured(this.name, this.missing());
    try {
      const productCode = await this.resolveProductCode(input);
      if (!productCode) return { success: false, message: `Monnify: no product found for ${input.kind}/${input.network || ''}` };
      const validation = await this.call('post', '/validate-customer', { productCode, customerId: input.target });
      if (validation?.requestSuccessful === false) {
        return { success: false, message: validation.responseMessage || 'Monnify customer validation failed' };
      }
      const body: any = {
        productCode, customerId: input.target,
        vendAmount: input.amountNaira, vendReference: input.requestId,
      };
      const instruction = validation?.responseBody?.vendInstruction;
      if (instruction?.requireValidationRef && instruction.validationReference) {
        body.validationReference = instruction.validationReference;
      }
      const vend = await this.call('post', '/vend', body);
      const rb = vend?.responseBody || {};
      const status = String(rb.vendStatus || '').toUpperCase();
      if (status === 'SUCCESS') {
        return { success: true, message: 'Transaction Successful', reference: rb.transactionReference || input.requestId, token: rb.token || rb.paymentToken || rb.vendToken, units: rb.units };
      }
      if (status === 'FAILED') return { success: false, message: vend?.responseMessage || 'Monnify vend failed', reference: rb.transactionReference };
      if (status === 'IN_PROGRESS' || status === 'PENDING') {
        return { success: false, pending: true, unknown: true, message: 'Monnify vend in progress', reference: rb.transactionReference || input.requestId };
      }
      return { success: false, unknown: true, message: vend?.responseMessage || 'Monnify vend outcome unknown' };
    } catch (error: any) {
      return { success: false, unknown: !error.response, message: 'Monnify bills provider unavailable' };
    }
  }

  async requery(requestId: string): Promise<'DELIVERED' | 'FAILED' | 'PENDING'> {
    if (!this.configured()) return 'PENDING';
    try {
      const data = await this.call('get', `/requery?vendReference=${encodeURIComponent(requestId)}`);
      const status = String(data?.responseBody?.vendStatus || '').toUpperCase();
      if (status === 'SUCCESS') return 'DELIVERED';
      if (status === 'FAILED') return 'FAILED';
      return 'PENDING';
    } catch { return 'PENDING'; }
  }
}

// ---------------------------------------------------------------------------
// VTU.ng Partner API (vtu.ng/api, developer.vtu.ng)
// Bearer secret key, Idempotency-Key required on purchases, async:
// 201 processing -> poll GET /v1/transactions/{idempotency-key}?type=bill_payment
// ---------------------------------------------------------------------------

export class VtungBills {
  readonly name = 'vtung';
  constructor(private client: BillsHttp = http, private env: NodeJS.ProcessEnv = process.env) {}

  private base() { return (this.env.VTUNG_BASE_URL || 'https://sandbox.vtu.ng/v1').replace(/\/$/, ''); }
  private key() { return this.env.VTUNG_API_KEY || this.env.VTU_API_KEY || ''; }
  missing(): string[] { return this.key() ? [] : ['VTUNG_API_KEY']; }
  configured(): boolean { return this.missing().length === 0; }
  private headers(idem?: string) {
    return { Authorization: `Bearer ${this.key()}`, 'Content-Type': 'application/json', ...(idem ? { 'Idempotency-Key': idem } : {}) };
  }

  async getDataPlans(network: string): Promise<any[]> {
    const res = await this.client.get(`${this.base()}/bills/data-plans?network=${networkSlug(network)}`, { headers: this.headers(), timeout: TIMEOUT });
    return res.data?.data || res.data?.plans || [];
  }

  async pay(input: BillInput): Promise<BillResult> {
    if (!this.configured()) return notConfigured(this.name, this.missing());
    const idem = idempotencyUuid(input.requestId);
    try {
      let endpoint: string; let body: any;
      if (input.kind === 'airtime') {
        endpoint = '/bills/airtime';
        body = { network: networkSlug(input.network), phone: input.target, amount: input.amountNaira };
      } else if (input.kind === 'data') {
        let variation = input.variationCode;
        if (!variation) {
          const plans = await this.getDataPlans(input.network || '');
          variation = plans.find((p: any) => Number(p.amount) === input.amountNaira)?.variation_code;
          if (!variation) return { success: false, message: `VTU.ng: no data plan at ₦${input.amountNaira} for ${input.network}` };
        }
        endpoint = '/bills/data';
        body = { network: networkSlug(input.network), phone: input.target, variation_code: variation };
      } else if (input.kind === 'electricity') {
        const verify = await this.client.post(`${this.base()}/bills/electricity/verify-meter`,
          { disco_slug: discoSlug(input.network), meter_number: input.target, meter_type: 'prepaid' },
          { headers: this.headers(), timeout: TIMEOUT });
        if (!verify.data?.verification) return { success: false, message: 'VTU.ng meter verification failed' };
        endpoint = '/bills/electricity';
        body = { disco_slug: discoSlug(input.network), meter_number: input.target, meter_type: 'prepaid', amount: input.amountNaira };
      } else if (input.kind === 'cable') {
        const provider = (input.network || '').toLowerCase();
        const verify = await this.client.post(`${this.base()}/bills/cable-tv/verify-smartcard`,
          { provider, smartcard_number: input.target }, { headers: this.headers(), timeout: TIMEOUT });
        if (!verify.data?.verification && !verify.data?.customer_name) {
          return { success: false, message: 'VTU.ng smartcard verification failed' };
        }
        endpoint = '/bills/cable-tv';
        body = input.variationCode
          ? { provider, smartcard_number: input.target, subscription_type: 'change', variation_code: input.variationCode }
          : { provider, smartcard_number: input.target, subscription_type: 'renew', amount: input.amountNaira };
      } else {
        return { success: false, message: `VTU.ng does not support ${input.kind}` };
      }
      const res = await this.client.post(`${this.base()}${endpoint}`, body, { headers: this.headers(idem), timeout: TIMEOUT });
      const tx = res.data?.transaction || {};
      const status = String(tx.status?.value || tx.status || '').toLowerCase();
      if (status === 'completed') {
        return { success: true, message: 'Transaction Successful', reference: tx.reference || input.requestId, token: tx.metadata?.electricity_token, units: tx.metadata?.electricity_units };
      }
      if (['failed', 'refunded', 'cancelled'].includes(status)) {
        return { success: false, message: res.data?.message || 'VTU.ng purchase failed', reference: tx.reference };
      }
      // 201 processing is the documented norm: engine must requery, never refund.
      return { success: false, pending: true, unknown: true, message: 'VTU.ng purchase processing', reference: tx.reference || input.requestId };
    } catch (error: any) {
      const code = error.response?.data?.error?.code;
      if (code && ['validation_failed', 'insufficient_funds', 'meter_cannot_vend', 'authentication_failed', 'invalid_scope'].includes(code)) {
        return { success: false, message: error.response.data.error.message || `VTU.ng ${code}` };
      }
      return { success: false, unknown: !error.response, message: 'VTU.ng bills provider unavailable' };
    }
  }

  async requery(requestId: string): Promise<'DELIVERED' | 'FAILED' | 'PENDING'> {
    if (!this.configured()) return 'PENDING';
    try {
      const res = await this.client.get(
        `${this.base()}/transactions/${idempotencyUuid(requestId)}?type=bill_payment`,
        { headers: this.headers(), timeout: TIMEOUT });
      const status = String(res.data?.transaction?.status?.value || '').toLowerCase();
      if (status === 'completed') return 'DELIVERED';
      if (['failed', 'refunded', 'cancelled'].includes(status)) return 'FAILED';
      return 'PENDING';
    } catch { return 'PENDING'; }
  }
}

// ---------------------------------------------------------------------------
// ClubKonnect (Nellobyte) legacy GET API: UserID + APIKey query params.
// Not yet signed up (2026-12-16), so endpoint/code tables below follow the
// long-standing public shape and MUST be confirmed against the dashboard
// docs after signup before any live float. Codes are overridable via
// CLUBKONNECT_CODES JSON. APIKey travels in the query string by design of
// this API: never log these URLs.
// ---------------------------------------------------------------------------

const CK_NETWORK: Record<string, string> = { mtn: '01', glo: '02', t2mobile: '03', airtel: '04', smile: '05' };
const CK_DISCO: Record<string, string> = {
  ikedc: '01', ekedc: '02', aedc: '03', kedco: '04', phed: '05', ibedc: '06',
  eedc: '07', kaedco: '08', jed: '09', bedc: '10', yedc: '11', abedc: '12',
};
const CK_CABLE: Record<string, string> = { dstv: '01', gotv: '02', startimes: '03' };

export class ClubKonnectBills {
  readonly name = 'clubkonnect';
  constructor(private client: BillsHttp = http, private env: NodeJS.ProcessEnv = process.env) {}

  private base() { return (this.env.CLUBKONNECT_BASE_URL || 'https://www.nellobytesystems.com').replace(/\/$/, ''); }
  missing(): string[] {
    return ['CLUBKONNECT_USER_ID', 'CLUBKONNECT_API_KEY'].filter((k) => !this.env[k]);
  }
  configured(): boolean { return this.missing().length === 0; }

  private codes(): { network: any; disco: any; cable: any } {
    let extra: any = {};
    try { extra = JSON.parse(this.env.CLUBKONNECT_CODES || '{}'); } catch { /* defaults */ }
    return {
      network: { ...CK_NETWORK, ...(extra.network || {}) },
      disco: { ...CK_DISCO, ...(extra.disco || {}) },
      cable: { ...CK_CABLE, ...(extra.cable || {}) },
    };
  }

  private async call(endpoint: string, params: Record<string, string>): Promise<any> {
    const qs = new URLSearchParams({
      UserID: this.env.CLUBKONNECT_USER_ID || '', APIKey: this.env.CLUBKONNECT_API_KEY || '', ...params,
    });
    const res = await this.client.get(`${this.base()}/${endpoint}?${qs.toString()}`, { timeout: TIMEOUT });
    return res.data;
  }

  private mapStatus(data: any, requestId: string): BillResult {
    const status = String(data?.status || '').toUpperCase();
    const code = String(data?.statuscode || '');
    if (code === '100' || status === 'ORDER_COMPLETED' || status === 'ORDER_SUCCESSFUL') {
      return { success: true, message: 'Transaction Successful', reference: data?.orderid || requestId, token: data?.metertoken || data?.token, units: data?.units };
    }
    if (status.includes('FAILED') || status.includes('CANCELLED') || code === '101' || code === '102') {
      return { success: false, message: data?.status || 'ClubKonnect purchase failed', reference: data?.orderid };
    }
    if (status.includes('RECEIVED') || status.includes('PROCESSING') || status.includes('PENDING')) {
      return { success: false, pending: true, unknown: true, message: 'ClubKonnect order processing', reference: data?.orderid || requestId };
    }
    return { success: false, unknown: true, message: 'ClubKonnect outcome unknown' };
  }

  async pay(input: BillInput): Promise<BillResult> {
    if (!this.configured()) return notConfigured(this.name, this.missing());
    const codes = this.codes();
    try {
      let data: any;
      if (input.kind === 'airtime') {
        data = await this.call('APIAirtimeV1.asp', {
          MobileNetwork: codes.network[networkSlug(input.network)] || '', Amount: String(input.amountNaira),
          MobileNumber: input.target, RequestID: input.requestId,
        });
      } else if (input.kind === 'data') {
        if (!input.variationCode) return { success: false, message: 'ClubKonnect data requires a DataPlan variation code' };
        data = await this.call('APIDatabundleV1.asp', {
          MobileNetwork: codes.network[networkSlug(input.network)] || '', DataPlan: input.variationCode,
          MobileNumber: input.target, RequestID: input.requestId,
        });
      } else if (input.kind === 'electricity') {
        const verify = await this.call('APICustomerVerifyV1.asp', {
          ElectricCompany: codes.disco[discoSlug(input.network)] || '', MeterType: '01', MeterNo: input.target,
        }).catch(() => null);
        if (verify && String(verify.status || '').toUpperCase().includes('INVALID')) {
          return { success: false, message: 'ClubKonnect meter verification failed' };
        }
        data = await this.call('APIElectricityV1.asp', {
          ElectricCompany: codes.disco[discoSlug(input.network)] || '', MeterType: '01', MeterNo: input.target,
          Amount: String(input.amountNaira), PhoneNo: input.customerPhone || '', RequestID: input.requestId,
        });
      } else if (input.kind === 'cable') {
        if (!input.variationCode) return { success: false, message: 'ClubKonnect cable requires a package variation code' };
        const verify = await this.call('APICustomerVerifyV1.asp', {
          CableTV: codes.cable[(input.network || '').toLowerCase()] || '', SmartCardNo: input.target,
        }).catch(() => null);
        if (verify && String(verify.status || '').toUpperCase().includes('INVALID')) {
          return { success: false, message: 'ClubKonnect smartcard verification failed' };
        }
        data = await this.call('APICableTVV1.asp', {
          CableTV: codes.cable[(input.network || '').toLowerCase()] || '', Package: input.variationCode,
          SmartCardNo: input.target, PhoneNo: input.customerPhone || '', RequestID: input.requestId,
        });
      } else {
        return { success: false, message: `ClubKonnect does not support ${input.kind}` };
      }
      return this.mapStatus(data, input.requestId);
    } catch (error: any) {
      return { success: false, unknown: !error.response, message: 'ClubKonnect bills provider unavailable' };
    }
  }

  async requery(requestId: string): Promise<'DELIVERED' | 'FAILED' | 'PENDING'> {
    if (!this.configured()) return 'PENDING';
    try {
      const data = await this.call('APIQueryV1.asp', { RequestID: requestId });
      const status = String(data?.status || '').toUpperCase();
      if (String(data?.statuscode || '') === '100' || status === 'ORDER_COMPLETED') return 'DELIVERED';
      if (status.includes('FAILED') || status.includes('CANCELLED')) return 'FAILED';
      return 'PENDING';
    } catch { return 'PENDING'; }
  }
}

export type BillsAdapterName = 'monnify' | 'vtung' | 'clubkonnect';

export function getBillsAdapter(name: string): MonnifyBills | VtungBills | ClubKonnectBills | null {
  switch (name.trim().toLowerCase().replace(/[^a-z]/g, '')) {
    case 'monnify': return new MonnifyBills();
    case 'vtung': return new VtungBills();
    case 'clubkonnect': return new ClubKonnectBills();
    default: return null;
  }
}
