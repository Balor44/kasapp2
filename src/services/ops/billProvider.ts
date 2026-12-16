import { BillPayService } from "../billpay.service";
import { VtpassService } from "../vtpass.service";
import { getBillsAdapter } from "../billsProviders";
import { BillProvider, ProviderResult } from "./types";

/**
 * Adapter between the operation engine and the real bill providers.
 * params: { provider, kind, target, amountNaira, network?, variationCode?, customerPhone? }
 * The request id is the operation's providerRef, so a retry can never buy twice.
 *
 * Provider selection: BILL_PROVIDER env (vtpass|flutterwave|monnify|vtung|
 * clubkonnect) overrides the per-call provider when set, so switching rails
 * is a config change. Unset = legacy behaviour exactly as before (WhatsApp
 * path passes VTPASS, chatbot path passes FLUTTERWAVE). New adapters fail
 * closed with a clear error when their credentials are absent.
 */
export function resolveBillProviderName(params: Record<string, any>): string {
  const fromEnv = (process.env.BILL_PROVIDER || "").trim().toLowerCase();
  if (fromEnv) return fromEnv;
  return String(params.provider || "vtpass").trim().toLowerCase();
}

export const billProvider: BillProvider = {
  async pay(requestId, p): Promise<ProviderResult> {
    const name = resolveBillProviderName(p);
    let result: any;
    const adapter = getBillsAdapter(name);
    if (adapter) {
      result = await adapter.pay({
        kind: p.kind, target: p.target, amountNaira: p.amountNaira,
        network: p.network, variationCode: p.variationCode,
        customerPhone: p.customerPhone, requestId,
      });
    } else if (name === "vtpass") {
      if (p.kind === "airtime" || p.kind === "data") {
        result = await VtpassService.buyAirtimeOrData(p.network, p.target, p.amountNaira, p.variationCode, requestId);
      } else if (p.kind === "electricity") {
        result = await VtpassService.payElectricity(p.network, p.target, p.amountNaira, p.customerPhone || "", requestId);
      } else {
        result = await VtpassService.payTv(p.network, p.target, p.amountNaira, p.customerPhone || "", requestId);
      }
    } else if (name === "flutterwave") {
      const fn =
        p.kind === "airtime" ? BillPayService.buyAirtime :
        p.kind === "data" ? BillPayService.buyData :
        p.kind === "electricity" ? BillPayService.payElectricity :
        p.kind === "water" ? BillPayService.payWater : BillPayService.payCable;
      result = await fn(p.target, p.amountNaira, p.network, requestId);
    } else {
      // Unknown provider name: fail closed, never guess a rail with money.
      throw new Error(`Unknown BILL_PROVIDER "${name}" (vtpass|flutterwave|monnify|vtung|clubkonnect)`);
    }
    if (result.success) return "DELIVERED";
    // No response / still processing means we do not know. Throw so the
    // engine requeries instead of refunding.
    if (result.unknown || result.pending) throw new Error(result.message || "Provider outcome unknown");
    return "FAILED";
  },

  async requery(requestId, p): Promise<ProviderResult> {
    const name = resolveBillProviderName(p);
    const adapter = getBillsAdapter(name);
    if (adapter) return adapter.requery(requestId);
    if (name === "vtpass") return VtpassService.requery(requestId);
    if (name === "flutterwave") return BillPayService.status(requestId);
    return "PENDING"; // unknown rail: never declare failure, human reviews
  },
};
