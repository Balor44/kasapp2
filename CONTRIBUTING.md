# Contributing to Kasapp

Thanks for helping. Kasapp is a custodial WhatsApp wallet for Kaspa — changes
that move money get extra scrutiny.

## Setup

```bash
npm install
cp .env.example .env   # fill in testnet values; never commit .env
npm test               # builds, then runs the unit tests (no DB/network needed)
```

Use `KASPA_NETWORK=testnet-10` and sandbox provider keys for any manual
testing. The server refuses live provider settings on a testnet.

## Ground rules

- **Never commit secrets** — seeds, API keys, database URIs, PINs, voucher
  codes. `.env.example` contains placeholders only.
- Money-out paths must keep: PIN gate, transaction lock, rate limit,
  per-tx/24h limits, kill-switch check, and an idempotent operation record.
  If you add a new money-out path, wire all of them and add tests.
- Voucher codes are bearer instruments: store hashes only, never log codes.
- Balance changes go through the ledger with an idempotency reference;
  never overwrite balances from a chain read.
- Keep changes minimal and focused; match the existing style (TypeScript,
  CommonJS, `node:test`).
- Every fix needs a test. `npm test` must be green before opening a PR.

## Pull requests

Describe what changed, why, how you tested it, and any migration or
environment changes. Flag anything that touches custody, PINs, vouchers,
limits, or the operator wallet in the PR title.

Security issues: see `SECURITY.md` — private advisory, not a public issue.
