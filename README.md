# Kasapp

**WhatsApp/Telegram wallet for Kaspa: send KAS to a friend, vouchers, airtime/data/bills.**
Send-to-a-friend is live in WhatsApp. Pilot (300 spots) is in preparation; bills vending and licensed-partner fiat rails are being onboarded, not claimed live.
Waitlist: https://www.mykasapp.com/#waitlist · Site: https://www.mykasapp.com · X: [@kasapp_tech](https://x.com/kasapp_tech)
Maintainer: [Nwafor Obinna Balor](https://github.com/Balor44) · TypeScript / Node.js · MIT

Kasapp is a Kaspa (KAS) wallet and bill payment service that runs inside WhatsApp. Users chat with a bot to create a wallet, send KAS to phone numbers, addresses or KNS names, buy and redeem vouchers, and pay for airtime, data, electricity, cable TV and water with KAS.

It is built to make Kaspa easy to use for people who have never used a crypto wallet, starting with Nigeria.


## How it works, and who holds the keys

Please read this section before using Kasapp with real funds. It describes what the code does today.

*   **The service holds the keys.** Each user gets a wallet generated on the server. The seed phrase is stored in MongoDB encrypted with AES 256 GCM, using `ENCRYPTION_KEY`. Whoever runs the service, and whoever has the database plus that key, can sign for users. This is a custodial design. Users can export their recovery phrase with `/export` after setting a PIN.
*   **Vouchers are operator held.** Creating a voucher sends KAS from the user's wallet to the operator wallet and records a bearer code. Redeeming pays out from the operator wallet. The `contracts/` folder holds an experimental covenant artifact, but vouchers are not enforced by an on chain contract today.
*   **High value lock.** Redeeming a voucher of 10,000 KAS or more through the merchant API requires the `ARGENT_MASTER_PIN`. This check applies to the merchant API only, not to redemption through WhatsApp.
*   **Bill payments.** KAS is sent on chain to the operator wallet, the bill is bought from the provider (VTpass or Flutterwave), and if the provider fails the KAS is refunded on chain. The operator keeps a prefunded Naira balance with the provider.
*   **Merchant API.** `POST /api/v1/merchant/redeem` lets a merchant redeem a voucher code to a Kaspa address. It requires the admin key and the merchant key.


## Requirements

*   Node.js 22 or newer (the Docker image uses Node 24)
*   MongoDB
*   Redis
*   A Meta WhatsApp Cloud API app, plus provider accounts for the features you turn on


## Setup

```bash
git clone https://github.com/Balor44/kasapp2.git
cd kasapp2
npm install
cp .env.example .env
```

Edit `.env` and replace every value. Generate secrets with `openssl rand -hex 32`. The server checks your configuration at startup and refuses to start if a secret is missing, still a placeholder, or the PIN is weak, if the Kaspa network name is invalid, or if the connected node is on a different network than `KASPA_NETWORK`.

Back up `ENCRYPTION_KEY`. If it is lost or changed, stored wallets cannot be decrypted.


## Running

```bash
npm run dev          # development with auto reload
npm run build        # compile TypeScript to dist/
npm start            # run the compiled server
npm test             # build, then run the unit tests
```

Docker: `docker build -t kasapp .` then run it with your environment variables. The container runs as a non root user.

Health endpoints:

*   `GET /health` returns 200 while the process is up.
*   `GET /ready` returns 200 only when MongoDB and Redis are reachable, otherwise 503.


More documentation:

*   `docs/DEPLOYMENT.md`: configuration, Render and Docker deployment, testnet checklist, mainnet go live and rollback.
*   `docs/MERCHANT_API.md`: the merchant voucher redemption endpoint.
*   `docs/TELEGRAM.md`: the optional Telegram adapter (same app and database as WhatsApp; off until `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` are set).


## Testing safely before mainnet

1.  Set `KASPA_NETWORK=testnet-10` and use a testnet operator address (it starts with `kaspatest:`).
2.  Use sandbox keys for Paystack, Flutterwave and VTpass (`VTPASS_BASE_URL=https://sandbox.vtpass.com/api`). On a testnet the server refuses to start if any of these is a live setting, so a test cannot spend real Naira.
3.  Send test messages without WhatsApp by calling `POST /api/message` with the `x-admin-key` header and a body like `{"phone": "+234...", "message": "balance"}`.
4.  Check that KAS leaves the user wallet, the operator wallet receives it, and a deliberate provider failure triggers a refund.


## Security notes

*   Startup configuration checks never print secret values.
*   The WhatsApp and Paystack webhooks verify signatures against the exact raw request body.
*   Voucher claims are atomic, so a code cannot be redeemed twice at the same time.
*   Set `CORS_ORIGINS` so only your own website can call the public API from a browser.
*   Never commit `.env`. Treat the operator seed phrase as the most sensitive value you have.

How money is kept safe from crashes:

*   Every payment, bill purchase, voucher payout and refund is an **operation** stored in MongoDB (`Operation` model). The transaction id is saved before it is broadcast, so after a crash the app looks the transaction up on chain instead of guessing.
*   A reconciler runs on start and every 30 seconds and finishes anything left open. It refunds only when failure is proven: the provider said failed, or the transaction was never seen and its inputs are still unspent after `OP_SETTLE_MS`. A timeout, an unreachable node or an unclear answer is never treated as a failure.
*   Anything it cannot decide goes to `NEEDS_REVIEW` and alerts the admin on WhatsApp. Nothing is paid or refunded automatically from that state.
*   Balances are exact integers (`balanceSompi`). Each credit and debit carries a reference that is stored in the same atomic update, so a retry can never apply twice.
*   VTpass request ids carry the Lagos date as VTpass requires, and bill purchases use one stable reference per operation, so a retry cannot buy twice.

Upgrading an existing database (take a backup first, both commands are dry runs until you add `--apply`):

    npm run migrate:balances
    npm run migrate:seeds

Known limits, so nobody is surprised:

*   The database ledger is the spendable balance. Chain reads only ever credit external deposits; they never overwrite the ledger, so funds committed to a bill or voucher cannot reappear. Use WhatsApp redemption, which pays on chain.
*   One operator hot wallet pays everything. Set `OPERATOR_MIN_RESERVE_KAS`, keep only a few days of float in it, and move the rest with `/admin sweep` to a cold wallet whose seed is never on the server (`COLD_WALLET_ADDRESS`).
*   Seeds are encrypted with one `ENCRYPTION_KEY`. Anyone with the database and that key can spend user funds. This is a custodial design.
*   Money-out limits are always on and apply to sends, bills, voucher creation and subscriptions. Established accounts default to 10,000 KAS per transaction / 25,000 KAS per day (`MAX_SEND_KAS_PER_TX` / `MAX_SEND_KAS_PER_DAY`). New accounts default to 2,500 KAS per transaction / 5,000 KAS per day for the first 72 hours (`NEW_ACCOUNT_MAX_KAS_PER_TX` / `NEW_ACCOUNT_MAX_KAS_PER_DAY` / `NEW_ACCOUNT_WINDOW_HOURS`), then established limits apply automatically. Env values win over code defaults, so update any old production values when changing caps.
*   Test on testnet with crash injection (kill the server right after a send, and while a provider call is in flight) before using real money.
*   Report vulnerabilities privately by opening a security advisory on GitHub rather than a public issue.


## Fees and fee routing

*   **Naira conversions (bills, voucher purchases):** the user pays the spot KAS value of the naira amount **plus a 5% margin** (`kasForNaira` in `src/utils/price.ts`). Example: a ₦5,000 bill at ₦50/KAS costs 105 KAS (100 spot + 5 margin). The KAS moves on chain from the user wallet to the **operator wallet** (`OPERATOR_WALLET_ADDRESS`); the operator buys the bill from its prefunded naira provider balance and keeps the margin in the operator wallet. On proven provider failure the full KAS amount is refunded on chain.
*   **WhatsApp bill flow** quotes a rate with a 2% spread (`rate * 0.98`) before PIN confirmation; the deducted KAS likewise routes to the operator wallet.
*   **Voucher creation:** the voucher's KAS value moves user → operator wallet and is held there until redemption pays it out. No separate voucher fee is charged.
*   **Sends:** no Kasapp fee; only the Kaspa network priority fee (`KASPA_PRIORITY_FEE_SOMPI`, default 10,000 sompi) applies.
*   **Sweep:** `/admin sweep [amount]` (admin phone only) moves operator hot-wallet funds above `OPERATOR_MIN_RESERVE_KAS` to `COLD_WALLET_ADDRESS`, whose seed is never on the server. Margin revenue accumulates in the operator wallet and is swept the same way.

## Pilot safety controls

*   Every money-out command (send, voucher, bills, subscriptions) requires the user's PIN, with lockout after 5 failed attempts (15 minutes), a per-user transaction lock, and rate limiting. Weak PINs (1234, 1111, sequences) are rejected.
*   Voucher codes are stored only as SHA-256 hashes and are redeemable only if funded (paid for or funded on chain). `GET /api/payment/verify` returns status only, never a code.
*   Kill switch: `/admin pause` / `/admin resume` (admin phone), `POST /api/admin/pause` (admin key), or `MONEY_OUT_PAUSED=1` in the environment. Pausing blocks all money-out paths; balances and inbound credits keep working.
*   See `SECURITY.md` for reporting, operator checklist (credential rotation, backups, monitoring) and known residual risks.

## License

MIT. See `LICENSE`.

## Pilot features
`/history` · pre-PIN confirmation summary (fee/margin + naira + balance after) · `/receive` QR + external deposit notifications (watcher job) · `/support` + `/status [ref]` · admin daily digest (`/admin digest`, 07:00 Lagos) + stuck-operation alerts · `/recipients` + `/again [n] [amount]` · `/checklist` onboarding (no money out until PIN set) · merchant `/sales` + payment notifications on WhatsApp and Telegram · `/referral` (rewards OFF by default; set REFERRAL_REWARD_KAS, REFERRAL_REWARD_CAP_KAS, REFERRAL_MAX_PER_REFERRER to enable capped payouts) · `/admin analytics` pilot funnel.
