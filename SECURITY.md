# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately via a GitHub security advisory on this
repository, not a public issue. Include steps to reproduce and the impact you
believe it has. Do not test against the production WhatsApp number or other
users' funds.

## Custodial design — read this first

Kasapp is custodial: user seed phrases are stored encrypted (AES-256-GCM,
`ENCRYPTION_KEY`) in MongoDB, and the operator wallet seed lives in the server
environment. Anyone with the database plus `ENCRYPTION_KEY`, or with the
operator seed, can spend funds. Keep pilot balances small, encourage users to
export their recovery phrase (`/export`, PIN-gated), and sweep operator funds
above the reserve to a cold wallet whose seed is never on the server.

## Controls in place

- PIN required for every money-out command and subscription activation;
  5 failed attempts lock PIN checks for 15 minutes; weak PINs rejected.
- Per-transaction and 24h money-out limits always on, enforced across sends,
  bills, voucher creation and subscriptions. Defaults: established accounts
  10,000/25,000 KAS; new accounts 2,500/5,000 KAS for the first 72 hours.
  All four values are env-configurable; production env overrides code defaults.
- Voucher codes stored only as SHA-256 hashes; redeemable only if funded.
  Payment verification endpoints never return a code.
- Kill switch: `/admin pause|resume|status`, `POST /api/admin/pause`, or
  `MONEY_OUT_PAUSED=1`. Blocks all money-out paths.
- Ledger is never overwritten by chain reads (credit-only deposit sync), so
  committed funds cannot resurrect.
- Webhook signatures verified over raw bodies; secrets/PINs/voucher codes are
  redacted from logs.

## Operator checklist before a real-funds pilot

1. **Rotate any credential that ever appeared in git history or logs**
   (database, Redis, API keys), then update the hosting environment and
   restart. History rewriting alone is not a substitute for rotation.
2. Automated MongoDB backups **and one tested restore** into a scratch
   database. Back up `ENCRYPTION_KEY` separately, offline.
3. External uptime monitoring on `GET /ready` with alerts to a channel the
   operator actually sees; review logs daily during the pilot.
4. Set explicit `MAX_SEND_KAS_PER_TX` / `MAX_SEND_KAS_PER_DAY` caps, keep the
   operator hot float at outstanding voucher liability + ~1 day of bills,
   and rehearse `/admin pause` once before inviting users.
5. Confirm the WhatsApp number strategy (Meta messaging policy) before
   piloting transfers on a number the business cannot afford to lose.

## Known residual risks

- Single `ENCRYPTION_KEY`, no KMS/HSM, no key rotation yet.
- Operator seed accepted in plaintext env form; prefer
  `OPERATOR_ENCRYPTED_MNEMONIC`.
- Script-minted vouchers (`src/scripts/generateVouchers.ts`) are created
  unfunded and are not redeemable until the operator funds them and marks
  `funded: true` deliberately.
- Legacy voucher cards issued before code hashing still store plaintext codes;
  they remain redeemable during transition and should be rotated/expired.
