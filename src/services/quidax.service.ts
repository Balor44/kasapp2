import axios from 'axios';
import crypto from 'crypto';

/**
 * Quidax swap / ramp adapter skeleton (2026-12-17).
 *
 * Built against Quidax's public docs before merchant signup, so keys can be
 * dropped in later without a rebuild. FAIL CLOSED: every call refuses when
 * its credential env var is absent, and nothing here is wired into the bot
 * yet. Valentine (Quidax) confirmed 2026-12-16/17: no sandbox, production
 * testing only, $100/month platform fee only once live, swap 0.3%.
 *
 * Two Quidax surfaces are covered:
 *  1. Ramp API (ramp-be.quidax.io, x-private-key header): purchase quotes,
 *     custodial on-ramp (NGN -> USDT/USDC) and off-ramp (USDT/USDC -> NGN)
 *     initiate / refresh / confirm / requery, keyed by merchant_reference.
 *  2. Core API swap quotation (master wallet + sub-accounts, Bearer key):
 *     POST /users/{id}/swap_quotation then confirm. Base URL and confirm
 *     path are env-configurable because the merchant docs must confirm them
 *     at onboarding; defaults follow the public SDK shape.
 *
 * Webhook verification: HMAC-SHA256 over the exact raw body with the app
 * secret (X-Ramp-Signature), timing-safe compare.
 */

export interface QuidaxHttp {
  get(url: string, config?: any): Promise<{ data: any; status?: number }>;
  post(url: string, body?: any, config?: any): Promise<{ data: any; status?: number }>;
  put(url: string, body?: any, config?: any): Promise<{ data: any; status?: number }>;
}

export interface QuidaxResult {
  success: boolean;
  unknown?: boolean; // request may have landed; requery, never blind-retry money moves
  message: string;
  data?: any;
}

const http: QuidaxHttp = axios as unknown as QuidaxHttp;
const TIMEOUT = 20000;

export interface QuidaxConfig {
  rampBaseUrl: string;
  rampPrivateKey?: string;
  coreBaseUrl: string;
  coreApiKey?: string;
  webhookSecret?: string;
  enabled: boolean;
}

export function quidaxConfig(env: NodeJS.ProcessEnv = process.env): QuidaxConfig {
  return {
    rampBaseUrl: (env.QUIDAX_RAMP_BASE_URL || 'https://ramp-be.quidax.io').replace(/\/$/, ''),
    rampPrivateKey: env.QUIDAX_RAMP_PRIVATE_KEY || undefined,
    coreBaseUrl: (env.QUIDAX_CORE_BASE_URL || 'https://www.quidax.com/api/v1').replace(/\/$/, ''),
    coreApiKey: env.QUIDAX_CORE_API_KEY || undefined,
    webhookSecret: env.QUIDAX_WEBHOOK_SECRET || undefined,
    enabled: env.QUIDAX_ENABLED === '1',
  };
}

function refuse(message: string): QuidaxResult {
  return { success: false, message };
}

async function call(fn: () => Promise<{ data: any }>, label: string): Promise<QuidaxResult> {
  try {
    const res = await fn();
    const body = res.data ?? {};
    if (body.status && body.status !== 'ok' && body.status !== 'success') {
      return { success: false, message: `${label}: ${body.message || body.status}`, data: body.data };
    }
    return { success: true, message: body.message || 'ok', data: body.data ?? body };
  } catch (err: any) {
    const status = err?.response?.status;
    const msg = err?.response?.data?.message || err?.message || 'request failed';
    // No HTTP response = outcome unknown for state-changing calls.
    return { success: false, unknown: !status, message: `${label}: ${msg}` };
  }
}

export class QuidaxService {
  constructor(private cfg: QuidaxConfig = quidaxConfig(), private client: QuidaxHttp = http) {}

  private rampHeaders() {
    return { 'x-private-key': this.cfg.rampPrivateKey, 'content-type': 'application/json', accept: 'application/json' };
  }
  private coreHeaders() {
    return { Authorization: `Bearer ${this.cfg.coreApiKey}`, 'content-type': 'application/json', accept: 'application/json' };
  }
  private rampReady(): QuidaxResult | null {
    if (!this.cfg.enabled) return refuse('Quidax adapter disabled (set QUIDAX_ENABLED=1 after merchant approval)');
    if (!this.cfg.rampPrivateKey) return refuse('Quidax ramp not configured (missing QUIDAX_RAMP_PRIVATE_KEY)');
    return null;
  }
  private coreReady(): QuidaxResult | null {
    if (!this.cfg.enabled) return refuse('Quidax adapter disabled (set QUIDAX_ENABLED=1 after merchant approval)');
    if (!this.cfg.coreApiKey) return refuse('Quidax core not configured (missing QUIDAX_CORE_API_KEY)');
    return null;
  }

  /** Informational quote, does not lock a rate or move funds. */
  async buyQuote(currency: string, fiatAmount: string, token: string, network: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    const q = new URLSearchParams({ currency, fiat_amount: fiatAmount, token, token_network: network });
    return call(() => this.client.get(`${this.cfg.rampBaseUrl}/api/v1/merchants/purchase_quotes/buy?${q}`, { headers: this.rampHeaders(), timeout: TIMEOUT }), 'buy quote');
  }

  async sellQuote(token: string, currency: string, tokenAmount: string, network: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    const q = new URLSearchParams({ token, currency, token_amount: tokenAmount, token_network: network });
    return call(() => this.client.get(`${this.cfg.rampBaseUrl}/api/v1/merchants/purchase_quotes/sell?${q}`, { headers: this.rampHeaders(), timeout: TIMEOUT }), 'sell quote');
  }

  /** NGN -> stablecoin. merchantReference must be unique per transaction. */
  async initiateOnRamp(input: {
    merchantReference: string; fromCurrency: string; toCurrency: string; fromAmount: string;
    customer: { email: string; firstName: string; lastName: string };
    walletAddress: string; network: string;
  }): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.post(`${this.cfg.rampBaseUrl}/api/v1/merchants/custodial/on_ramp_transactions/initiate`, {
      from_currency: input.fromCurrency, to_currency: input.toCurrency, from_amount: input.fromAmount,
      merchant_reference: input.merchantReference,
      customer: { email: input.customer.email, first_name: input.customer.firstName, last_name: input.customer.lastName },
      wallet_address: { address: input.walletAddress, network: input.network },
    }, { headers: this.rampHeaders(), timeout: TIMEOUT }), 'initiate on-ramp');
  }

  async refreshOnRamp(merchantReference: string, fromCurrency: string, toCurrency: string, fromAmount: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.put(`${this.cfg.rampBaseUrl}/api/v1/merchants/custodial/on_ramp_transactions/${encodeURIComponent(merchantReference)}/refresh`,
      { from_currency: fromCurrency, to_currency: toCurrency, from_amount: fromAmount },
      { headers: this.rampHeaders(), timeout: TIMEOUT }), 'refresh on-ramp');
  }

  /** Confirm generates the single-use bank account; customer pays exact amount_expected. */
  async confirmOnRamp(merchantReference: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.post(`${this.cfg.rampBaseUrl}/api/v1/merchants/custodial/on_ramp_transactions/${encodeURIComponent(merchantReference)}/confirm`, {},
      { headers: this.rampHeaders(), timeout: TIMEOUT }), 'confirm on-ramp');
  }

  async requeryOnRamp(merchantReference: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.get(`${this.cfg.rampBaseUrl}/api/v1/merchants/on_ramp_transaction/${encodeURIComponent(merchantReference)}`,
      { headers: this.rampHeaders(), timeout: TIMEOUT }), 'requery on-ramp');
  }

  /** Stablecoin -> NGN. Bank account is attached before confirm. */
  async initiateOffRamp(input: {
    merchantReference: string; fromCurrency: string; toCurrency: string; fromAmount: string;
    customer: { email: string; firstName: string; lastName: string };
  }): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.post(`${this.cfg.rampBaseUrl}/api/v1/merchants/custodial/off_ramp_transactions/initiate`, {
      from_currency: input.fromCurrency, to_currency: input.toCurrency, from_amount: input.fromAmount,
      merchant_reference: input.merchantReference,
      customer: { email: input.customer.email, first_name: input.customer.firstName, last_name: input.customer.lastName },
    }, { headers: this.rampHeaders(), timeout: TIMEOUT }), 'initiate off-ramp');
  }

  async addOffRampBankAccount(merchantReference: string, accountNumber: string, bankCode: string, currencyCode = 'ngn'): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.post(`${this.cfg.rampBaseUrl}/api/v1/merchants/custodial/off_ramp_transactions/${encodeURIComponent(merchantReference)}/bank_account`,
      { account_number: accountNumber, bank_code: bankCode, currency_code: currencyCode },
      { headers: this.rampHeaders(), timeout: TIMEOUT }), 'add off-ramp bank account');
  }

  async confirmOffRamp(merchantReference: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.post(`${this.cfg.rampBaseUrl}/api/v1/merchants/custodial/off_ramp_transactions/${encodeURIComponent(merchantReference)}/confirm`, {},
      { headers: this.rampHeaders(), timeout: TIMEOUT }), 'confirm off-ramp');
  }

  async requeryOffRamp(merchantReference: string): Promise<QuidaxResult> {
    const gate = this.rampReady(); if (gate) return gate;
    return call(() => this.client.get(`${this.cfg.rampBaseUrl}/api/v1/merchants/off_ramp_transaction/${encodeURIComponent(merchantReference)}`,
      { headers: this.rampHeaders(), timeout: TIMEOUT }), 'requery off-ramp');
  }

  /** Core API instant swap quotation on a sub-account (master wallet model). */
  async createSwapQuotation(userId: string, fromCurrency: string, toCurrency: string, fromAmount: string): Promise<QuidaxResult> {
    const gate = this.coreReady(); if (gate) return gate;
    return call(() => this.client.post(`${this.cfg.coreBaseUrl}/users/${encodeURIComponent(userId)}/swap_quotation`,
      { from_currency: fromCurrency, to_currency: toCurrency, from_amount: fromAmount },
      { headers: this.coreHeaders(), timeout: TIMEOUT }), 'create swap quotation');
  }

  async confirmSwapQuotation(userId: string, quotationId: string): Promise<QuidaxResult> {
    const gate = this.coreReady(); if (gate) return gate;
    const path = process.env.QUIDAX_CORE_CONFIRM_PATH || `/users/${encodeURIComponent(userId)}/swap_quotation/${encodeURIComponent(quotationId)}/confirm`;
    return call(() => this.client.post(`${this.cfg.coreBaseUrl}${path}`, {}, { headers: this.coreHeaders(), timeout: TIMEOUT }), 'confirm swap quotation');
  }

  /** Verify X-Ramp-Signature: HMAC-SHA256 hex over exact raw body. */
  verifyWebhook(rawBody: Buffer | string, signatureHeader: string | undefined): boolean {
    if (!this.cfg.webhookSecret || !signatureHeader) return false;
    const expected = crypto.createHmac('sha256', this.cfg.webhookSecret).update(rawBody).digest('hex');
    const given = signatureHeader.trim().toLowerCase().replace(/^sha256=/, '');
    if (given.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  }
}
