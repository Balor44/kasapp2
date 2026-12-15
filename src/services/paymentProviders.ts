import axios from 'axios';

/**
 * Provider-agnostic voucher-payment adapter.
 *
 * Kasapp sells a voucher that is a claim on KAS, so the collection provider
 * must knowingly accept that use case (partner-as-principal where required).
 * Swapping providers is a config change (PAYMENT_PROVIDER) plus implementing
 * initialize + webhook verification for that provider — fulfilment, reveal
 * and delivery stay identical. See docs/VOUCHER-PAYMENTS.md for the route
 * ranking and why Paystack sandbox cannot simply become live.
 */

export interface InitializeInput {
  email: string;
  phone: string;
  amountNaira: number;
  txRef: string;
  redirectUrl: string;
}

export interface InitializeResult {
  paymentUrl: string;
  provider: string;
}

export interface NormalizedPaymentEvent {
  reference: string;
  amountNaira: number;
  phone?: string;
  currency: string;
}

export interface PaymentProvider {
  readonly name: string;
  /** True when credentials are present in env. Never logs secret values. */
  configured(): boolean;
  initialize(input: InitializeInput): Promise<InitializeResult>;
}

export class ProviderNotConfiguredError extends Error {
  constructor(public provider: string, public missing: string[]) {
    super(`Payment provider "${provider}" is not configured (missing: ${missing.join(', ')})`);
    this.name = 'ProviderNotConfiguredError';
  }
}

class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack';
  configured(): boolean {
    return Boolean(process.env.PAYSTACK_SECRET_KEY);
  }
  async initialize(input: InitializeInput): Promise<InitializeResult> {
    if (!this.configured()) throw new ProviderNotConfiguredError(this.name, ['PAYSTACK_SECRET_KEY']);
    const response = await axios.post(
      'https://api.paystack.co/transaction/initialize',
      {
        email: input.email,
        amount: input.amountNaira * 100, // kobo
        reference: input.txRef,
        callback_url: input.redirectUrl,
        metadata: { user_phone: input.phone, amount_naira: input.amountNaira },
      },
      { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' } }
    );
    if (!response.data?.status || !response.data?.data?.authorization_url) {
      throw new Error('Failed to generate Paystack payment link');
    }
    return { paymentUrl: response.data.data.authorization_url, provider: this.name };
  }
}

/**
 * Lenco stub: application/KYC is under review, so no credentials or confirmed
 * collections-API contract exist yet. Deliberately does NOT invent endpoints
 * or a webhook signature scheme — implement initialize/verify from Lenco's
 * written API docs once the account is approved, then set PAYMENT_PROVIDER=lenco.
 * Config names are placeholders for that day: LENCO_API_KEY, LENCO_WEBHOOK_SECRET.
 */
class LencoProvider implements PaymentProvider {
  readonly name = 'lenco';
  configured(): boolean {
    return Boolean(process.env.LENCO_API_KEY && process.env.LENCO_WEBHOOK_SECRET);
  }
  async initialize(_input: InitializeInput): Promise<InitializeResult> {
    const missing = ['LENCO_API_KEY', 'LENCO_WEBHOOK_SECRET'].filter((k) => !process.env[k]);
    throw new ProviderNotConfiguredError(this.name, missing.length ? missing : ['LENCO_API_IMPLEMENTATION']);
  }
}

const PROVIDERS: Record<string, () => PaymentProvider> = {
  paystack: () => new PaystackProvider(),
  lenco: () => new LencoProvider(),
};

export function getPaymentProvider(name = process.env.PAYMENT_PROVIDER || 'paystack'): PaymentProvider {
  const factory = PROVIDERS[name.trim().toLowerCase()];
  if (!factory) throw new ProviderNotConfiguredError(name, ['PAYMENT_PROVIDER (paystack|lenco)']);
  return factory();
}

export function knownProviders(): string[] {
  return Object.keys(PROVIDERS);
}
