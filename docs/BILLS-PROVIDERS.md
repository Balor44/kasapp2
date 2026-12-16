# Bills providers

VTpass live access has been silent since the 12 Dec 2026 escalation and
Flutterwave declined Kasapp, so three alternative rails are built as
adapters behind one switch. **None is live.** Status on 2026-12-16:
Monnify enquiry sent, VTU.ng chase sent, ClubKonnect not yet signed up.

## Switching

`BILL_PROVIDER=vtpass|flutterwave|monnify|vtung|clubkonnect` overrides the
per-call provider. Unset keeps legacy behaviour exactly (WhatsApp path
VTPASS, chatbot path FLUTTERWAVE). Adapters fail closed with a clear
"not configured" error when credentials are absent, and default to sandbox
hosts where the provider offers one, so a switch flip alone cannot spend
real money. Pending/processing outcomes throw into the ops engine requery
path; they are never treated as success or refunded as failure.

## Env per provider (set only when keys arrive, in Northflank, never in git)

### Monnify — developers.monnify.com/docs/bills-payment
- `MONNIFY_API_KEY`, `MONNIFY_SECRET_KEY` (dashboard Developers section)
- `MONNIFY_BASE_URL=https://sandbox.monnify.com` → `https://api.monnify.com` live
- `MONNIFY_BILLS_PATH` — confirm the exact bills path segment against the
  API reference at onboarding (public guide documents the flow:
  categories → billers → products → validate → vend → requery, Bearer token
  from `POST /api/v1/auth/login` Basic auth)
- Optional `MONNIFY_PRODUCT_CODES` JSON map (`{"airtime:mtn":"..."}`) to
  skip discovery; otherwise product codes are discovered per transaction
- Commission typically 0.5–2%. Frame onboarding as bills-only merchant.

### VTU.ng Partner API — vtu.ng/api
- `VTUNG_API_KEY` (secret key, `vtu_sk_test_...` sandbox / `vtu_sk_live_...`)
- `VTUNG_BASE_URL=https://sandbox.vtu.ng/v1` → `https://api.vtu.ng/v1` live
- Live keys need Tier 2 KYC + active Agent Tier. Purchases are async
  (201 processing), idempotency key derived deterministically from the
  operation id, requery by that key. Verify-meter / verify-smartcard run
  before electricity/cable purchases. Data plans resolved by amount when
  no variation code is supplied.
- Watch the wallet funding fee and agent upgrade fee — still unanswered
  from the 12 Dec enquiry; they decide whether margins survive.

### ClubKonnect (Nellobyte) — legacy GET API
- `CLUBKONNECT_USER_ID`, `CLUBKONNECT_API_KEY`
- `CLUBKONNECT_BASE_URL=https://www.nellobytesystems.com`
- Optional `CLUBKONNECT_CODES` JSON to override network/DisCo/cable codes
- **Before any live float:** sign up, confirm endpoint names, code tables,
  dashboard commission rates and wallet funding fee against the dashboard
  docs — the adapter follows the long-standing public API shape
  (`APIAirtimeV1.asp` etc., UserID+APIKey query params, RequestID
  idempotency) but has not been verified against a real account.
  APIKey travels in the query string by design: never log these URLs.
  Data and cable require explicit variation/package codes.

## Known limitation

The ops engine result is DELIVERED/FAILED/PENDING only, so an electricity
token returned by a new adapter is not yet delivered to the user in chat
(same as the existing VTpass ops path). Wire token delivery before
announcing electricity on any new rail.
