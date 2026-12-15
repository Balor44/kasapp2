# Kasapp on Telegram

Telegram is a second front door into the same Kasapp app: same server, same
MongoDB database, same wallet. WhatsApp is positioned as the naira bills
channel; Telegram exposes the full wallet command set already in the core
(balance, send, vouchers, airtime/data/electricity/cable/water, PIN, export).
The adapter adds no conversion, OTC or fiat-collection logic.

## How it works

```
WhatsApp webhook ─┐
                  ├─> ChatbotService core ─> MongoDB (users keyed by phone)
Telegram webhook ─┘        (AI parser, wallet, bills, vouchers, ledger)
```

- `POST /api/telegram/webhook` (`src/routes/telegram.routes.ts`) verifies
  Telegram's `X-Telegram-Bot-Api-Secret-Token` header against
  `TELEGRAM_WEBHOOK_SECRET` (constant-time, fails closed), drops duplicate
  `update_id`s via Redis, and ignores non-private chats and bots.
- A Telegram account is linked to the existing phone-keyed user through the
  additive `telegramId` field on the user document. After linking, every
  command is passed to `ChatbotService.processIncomingMessage(phone, text)` —
  the same entry point the WhatsApp route uses. Balance and history are shared.
- Money-out commands (`/send`, `/voucher`, `/airtime`, `/data`,
  `/electricity`, `/cable`, `/water`, including natural-language and
  AI-parsed forms) always require the transaction PIN first. The pending
  command is held in the shared Redis user state for 5 minutes.
- Replies are sent as plain text (WhatsApp markdown is stripped), chunked to
  Telegram's 4096-character limit.

## Linking a Telegram account

Two ways, both end at the same user record:

1. **Share contact.** The bot shows a "Share my phone number" button. The
   contact is only trusted when it is the sender's own (`contact.user_id`
   matches the sender). If the phone already has a Kasapp wallet it is linked;
   if not, a wallet is provisioned exactly as on WhatsApp signup.
2. **One-time code.** On WhatsApp the user sends `/linktelegram` and gets an
   8-character code (10 minutes, single use, only its SHA-256 hash is stored
   in Redis). On Telegram they send `/link CODE`, or open
   `https://t.me/<bot>?start=CODE`.

Conflicts are refused, never overwritten: a phone already linked to another
Telegram account, or a Telegram account already linked to another phone,
stays as it is and the user is told to contact support.

## Schema change

Additive only, on the existing `users` collection:

- `telegramId` (string, sparse unique index), `telegramUsername`,
  `telegramLinkedAt` — all optional; existing WhatsApp-only users are
  untouched and need no rewrite.

Prepare the index (dry run first, backup before applying):

```bash
npm run migrate:telegram            # reports duplicates + index state
npm run migrate:telegram -- --apply # creates the sparse unique index
```

## Setup (operator steps)

1. Create the bot with [@BotFather](https://t.me/BotFather): `/newbot`, pick a
   name and username, copy the token. Optionally `/setcommands` with:
   `start`, `balance`, `help`, `redeem`, `link`.
2. Set environment variables (never commit real values):

   ```bash
   TELEGRAM_BOT_TOKEN=<token from BotFather>
   TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 32)
   TELEGRAM_BOT_USERNAME=<bot username without @>
   ```

   Both token and secret are required together; with neither set the adapter
   is off and the webhook returns 503. Startup env checks reject placeholders
   and half-configured pairs.
3. Run the index migration above, then deploy as usual.
4. Register the webhook (replace the placeholders):

   ```bash
   curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
     -H 'Content-Type: application/json' \
     -d '{"url":"https://<your-domain>/api/telegram/webhook","secret_token":"<TELEGRAM_WEBHOOK_SECRET>","allowed_updates":["message","callback_query"]}'
   ```

5. Test: message the bot `/start`, link by sharing your number or with a
   WhatsApp `/linktelegram` code, then `/balance`. Confirm the balance matches
   WhatsApp, and that a money-out command asks for the PIN.

To turn the adapter off: `deleteWebhook` on the Bot API and unset the two
environment variables.

## Verified vs not verified

- Verified locally: TypeScript build, unit tests for update parsing, command
  routing, PIN-gate classification, reply formatting and link codes
  (`src/__tests__/telegram.test.ts`), plus the existing test suite.
- **Not verified live:** no bot token was available during development, so
  the webhook, contact sharing, inline buttons and PIN flow have not been run
  against the real Telegram Bot API or a live database. Do the test in step 5
  on testnet/sandbox settings before announcing the bot.
