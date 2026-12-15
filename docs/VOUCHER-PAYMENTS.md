# Voucher payment routing

A Kasapp voucher is a bearer claim on KAS. Selling it for naira is therefore
a crypto sale, not an ordinary e-commerce checkout: the collection provider
must accept that use case knowingly, ideally in writing, and where Nigerian
licensing requires it a licensed partner must be principal for KYC/conversion
with Kasapp as interface. Routing around a provider's refusal (e.g. describing
the voucher as a generic digital product) risks frozen settlement and account
closure, and does not cure the licensing question.

## Current state (15 Dec 2026)

- Frontend validated against **Paystack sandbox**. Paystack declined live API
  keys for Kasapp as crypto-related, so sandbox success does not convert to
  live. Keep Paystack for sandbox/demo only unless a separate naira-only
  merchant is assessed and approved for a genuinely non-crypto product.
- **Lenco**: CAC Business Name application/KYC under review; physical
  verification + compliance call pending. Collections pricing seen:
  0.5% capped ₦150 per virtual-account collection (confirm in writing,
  plus limits/settlement). No credentials or confirmed API contract yet.
- **Busha**: Tier 1 terms received ($5,000/day, $20,000/month; KYB pack
  prepared, not submitted). WhatsApp-originated flow not explicitly approved
  in writing; flat ₦150 deposit fee is 3% on a ₦5,000 ticket.
- **Quidax**: technical team pending; full SEC registration reported
  10 Dec 2026. Ramp/API as licensed principal is the cleanest long-term shape
  if they accept KAS/voucher flow in writing.
- **Squad**: requires GTBank Corporate settlement; no GTBank account/referees.
  Fallback only.

## Route ranking (fastest lawful first)

1. **Licensed partner-as-principal (Quidax first, Busha second)** — partner
   handles KYC/conversion/settlement under its licence; Kasapp is interface.
   Slowest to sign, only route that cleanly answers "who is selling KAS?".
   Ask explicitly, in writing: voucher/KAS flow, WhatsApp-originated orders,
   supported currencies (USDT/USDC/cNGN bridge if KAS unsupported), fees,
   limits, settlement timing.
2. **Lenco collections, if approved with the use case disclosed** — fastest
   naira collection once KYC clears, but collection ≠ crypto-sale licence.
   Only lawful for voucher sales if Lenco accepts the disclosed use case and
   the conversion leg sits with a licensed partner (or counsel confirms the
   structure). Do not launch voucher sales on a generic collections approval.
3. **Squad / GTBank Corporate** — only if Lenco and partners fail; referee
   and corporate-account barriers make it the slowest collection route, and
   collection still is not a crypto-sale licence.
4. **Paystack live and Flutterwave** — both declined (Flutterwave gave a
   blatant no and did not reply when asked what licence they would need).
   Do not retry either under a relabelled product.
5. **Manual bank transfer to Moniepoint + manual voucher issue** — pilot-only
   bridge for a handful of known users; does not scale, reconciliation and
   licensing exposure remain. Cap it, log it, retire it when a partner signs.

Sandbox vs live: sandbox proves code, never permission. Every provider above
needs (a) account approval, (b) written use-case acceptance, (c) live
credentials, (d) webhook signature scheme from official docs — in that order.

## What is built now (provider-agnostic)

- `PAYMENT_PROVIDER=paystack|lenco` adapter
  (`src/services/paymentProviders.ts`). Paystack initialize is implemented
  (sandbox); Lenco is an honest stub that refuse until credentials
  and a confirmed contract exist — no invented endpoints/signatures.
- `PaymentIntent` created before redirect: binds reference, buyer, amount and
  a one-time reveal token (hash only stored).
- Webhook fulfilment is shared: funded voucher created exactly once
  (unique `transactionRef`, code hashed at rest).
- **Delivery**: if the buyer linked Telegram, the code is sent there and the
  web reveal is disabled. Otherwise the checkout success page presents the
  reveal token (`x-reveal-token` header) to `GET /api/payment/verify` and
  receives the code exactly once; ciphertext is cleared on reveal. Without
  the token, verify remains status-only.
- Frontend contract: store `reveal_token` from initialize (memory/
  sessionStorage, never in a shareable URL), poll verify with it after
  redirect, show the code once with "save this now" copy and redeem links.

## Balor next steps

1. Lenco: finish physical verification/compliance; get fees, limits,
   settlement and use-case acceptance in writing.
2. Quidax: chase technical-team call; put the partner-as-principal questions
   above to them. Busha: send clarification questions before KYB.
3. Decide pilot bridge: capped manual Moniepoint issue vs wait for partner.
4. On provider approval: implement that adapter's initialize + webhook
   verification from official docs, set env, flip `PAYMENT_PROVIDER`,
   run a ₦3,000 live test end-to-end (buy → reveal/Telegram → redeem).
