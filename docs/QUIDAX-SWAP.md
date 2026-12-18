# Quidax swap adapter (skeleton)

Status 2026-12-17: built against public docs, **not wired into the bot, no keys, fail-closed**.
Merchant signup/KYB/SCUML still pending; Valentine confirmed no sandbox (production
testing only) and $100/month platform fee only once live. Swap fee 0.3% per commercials PDF.

## Surfaces
- Ramp API `https://ramp-be.quidax.io`, header `x-private-key`: buy/sell purchase quotes,
  custodial on-ramp (NGN -> USDT/USDC) and off-ramp (USDT/USDC -> NGN)
  initiate/refresh/confirm/requery keyed by unique `merchant_reference`.
  Confirm on-ramp generates a single-use bank account; customer must pay exact
  `amount_expected` from a name-matching account.
- Core API (master wallet + sub-accounts, Bearer key): `POST /users/{id}/swap_quotation`
  + confirm. Confirm path/base URL env-configurable; verify against merchant docs at onboarding.
- Webhooks: verify `X-Ramp-Signature` HMAC-SHA256 over exact raw body (`QUIDAX_WEBHOOK_SECRET`).
  Events include buy/sell transaction processing/successful/failed. Requery before crediting.

## Env (set in Northflank only, never chat)
`QUIDAX_ENABLED=1`, `QUIDAX_RAMP_PRIVATE_KEY`, `QUIDAX_CORE_API_KEY`, `QUIDAX_WEBHOOK_SECRET`,
optional base URL overrides. Without `QUIDAX_ENABLED=1` and keys every call refuses.

## Before live
1. Merchant signup + KYB (Business Name acceptance still unconfirmed in writing).
2. SCUML number. 3. Dojah KYC agreement shared with Quidax.
4. Written answers: WhatsApp-originated orders, KAS bridge route, limits/refunds.
5. Small production test (no sandbox): quote -> initiate -> confirm -> exact-amount deposit
   -> webhook -> requery, then off-ramp back. Reconcile fees (0.3% swap, NGN withdrawal
   free < ₦10,000 / ₦250 above).
