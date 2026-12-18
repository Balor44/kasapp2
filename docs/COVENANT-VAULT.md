# Covenant operator vault — design, prototype evidence, deployment runbook

Status: **prototype on branch `feat/covenant-vault`, disabled by default, nothing
funded, nothing broadcast, no live money path changed.** Mainnet-grade design
validated locally: SilverScript compilation, unit tests, and unsigned
mainnet-shaped transaction construction. Funding a real vault is a separate,
explicit decision (see "Approvals Balor must give").

## 1. What exists today (audit)

The operator wallet is a **single-key hot wallet**. One seed
(`OPERATOR_WALLET_MNEMONIC`, resolved in `src/utils/operator.ts`) signs every
operator spend through the ops engine (`src/services/ops/`, PAYOUT operations
via `KaspaService.sendSompi`):

| Spend path | From | Destination constraint today |
|---|---|---|
| Merchant redeem (`merchant.controller`) | operator | any address the merchant supplies |
| Voucher chain redeem (`vouchers.ts`) | operator | user's wallet |
| Bill refund leg (`payments.ts`) | operator | user's wallet |
| Admin sweep (`admin.service`) | operator | `COLD_WALLET_ADDRESS` (app-level check) |
| Voucher funding / bill pay leg | user wallet | operator address |

Existing protections are all **app-level**: per-user limits (100 KAS/tx,
200 KAS/day, `src/services/limits.ts`), money-out kill switch, reserve alerts,
idempotent ops engine with write-ahead txids. All of them evaporate if the
operator seed or the server is compromised: the key can drain the whole
balance to any address in one transaction, and no consensus rule objects.

The Argent artifact is decorative. `src/wallet/vault.service.ts` loads
`contracts/VoucherEscrow.json` and never uses it; `createVoucherEscrow` funds
the plain operator address, `redeemVoucherEscrow` pays out of the operator
wallet and does not even check the secret code. The `.ag` source itself only
checks `sha256(secret_code) == secret_hash` — no recipient, amount, or expiry
binding — so even if it were deployed, whoever revealed the secret first
could send the funds anywhere (front-runnable on a public mempool).

## 2. Design: three tiers

```
┌─────────────┐   topUp / genesis    ┌──────────────────┐  release tranche  ┌─────────────┐
│ COLD reserve │ ───────────────────▶ │ COVENANT VAULT   │ ────────────────▶ │ HOT FLOAT   │
│ offline key  │ ◀─────────────────── │ 1 UTXO, script   │   capped, daily,  │ operator    │
│ never server │   sweepToCold        │ rules = consensus│   pinned dest     │ plain P2PK  │
└─────────────┘                      └──────────────────┘                   └──────┬──────┘
        ▲ largeRelease co-sign (hot+cold)          ▲ guardian sweep                │ arbitrary
        └──────────────────────────────────────────┘                               ▼ user payouts
```

- **Cold reserve** — offline key, bulk of funds, seed never on the server
  (already the `/admin sweep` model).
- **Covenant vault** (`contracts/OperatorVault.sil`) — one UTXO holding the
  operating reserve behind consensus-enforced rules. It refills the hot
  float in capped tranches; it can never pay anyone else.
- **Hot float** — the existing operator wallet, kept small. It must stay
  plain P2PK because user payouts go to arbitrary addresses; no covenant can
  whitelist those. Its balance is the remaining blast radius, so it is capped
  and monitored, with excess swept away.

Why tranche-to-hot instead of covenant-pays-user-directly: a direct-payout
covenant cannot pin the destination (users are arbitrary), so a stolen hot
key could drain it at the cap rate **to the thief**. Pinning the tranche
destination to the hot float means a stolen key extracts at most the float
plus one tranche per period into an address we control and watch — buying
detection time to sweep the vault to cold with the guardian key.

### Vault entries (`OperatorVault.sil`, SilverScript)

| Entry | Who | Rule |
|---|---|---|
| `release(sig, amount, fee)` | hot key | amount ≤ release cap; UTXO age ≥ period (DAA); output[0] = pinned hot address, exact amount; output[1] recreates this exact covenant with the change (or terminal emptying); fee ≤ maxFee; exactly 1 input |
| `largeRelease(hotSig, coldSig, amount, fee)` | hot + **offline cold** co-sign | amount ≤ large cap; no age limit; destination still pinned hot; successor rule identical |
| `sweepByHot` / `sweepByGuardian(sig, fee)` | hot, or off-server guardian | everything to pinned cold address, single output, no successor. Emergency exit that cannot be redirected |
| `topUp(sig, fee)` | hot key + funder input | merges a refill into the canonical vault UTXO (input[0] vault, input[1] funding, single successor output = sum − fee). Prevents fragmentation |

Key details:

- **Rate limit without state.** The successor UTXO's age restarts at each
  release, and `release` requires `this.ageDaa >= releasePeriodDaa`
  (relative DAA lock; the spending input's `sequence` carries the same
  value). Cap-per-period falls out of cap-per-release × one release per
  period. No mutable state, no `validateOutputState`, nothing to desync.
  A stateful spent-in-window variant is possible later if bursty refills are
  needed; v1 deliberately chooses the simpler, auditable rule.
- **Fragmentation is the enemy.** Every separate vault UTXO carries its own
  cap and age clock, so N fragments = N× the extraction rate. Discipline:
  exactly one canonical vault UTXO; refills go through `topUp`, never as a
  fresh payment to the vault address. (Anyone *can* pay the vault address —
  that creates a fragment. The monitor must alert on >1 UTXO at the vault
  address and consolidate via sweep + re-genesis if it happens. This is an
  operational rule, honestly not a consensus one. KIP-20 covenant IDs could
  authenticate lineage for tracking, but native-KAS scarcity does not need
  them and they do not stop fragmentation by themselves.)
- **Fee bound.** `fee` is an explicit argument capped by `maxFeeSompi`, with
  input/output shapes pinned, so value conservation makes the fee exact.
  A spender cannot siphon to miners beyond the bound.
- **Keys/caps are immutable.** Constructor args are baked into the redeem
  script; the P2SH address commits to them. Rotation = sweep to cold, fund a
  new vault. There is no admin edit path — by design.
- **Guardian sweep griefing tradeoff.** The guardian can force a sweep to
  cold at any time (denial of operations, funds safe). That is the correct
  failure direction for a compromise-response key; keep it off-server,
  ideally on a separate device/person from the cold key.

### Voucher escrow (`VoucherEscrowV2.sil`)

Binds what the Argent artifact did not: **recipient** (pinned pubkey, exact
output), **amount** (UTXO value; payout = value − bounded fee, 1-in/1-out),
**secret** (`sha256(secret) == secretHash`, same hash as today), **expiry**
(refund to pinned refund address at/after expiry, refund-key signed).
Destination pinning makes mempool secret revelation harmless — a
front-runner can only pay the intended recipient sooner.

Honest limits: expiry is HTLC semantics — after expiry both redeem and
refund are valid and the first to confirm wins (a locktime cannot prove
"before expiry"). Bearer vouchers whose recipient is unknown at issuance
must not be funded into this covenant until claim time, when the recipient
is fixed; pre-claim value stays in the app ledger. A secret-only covenant
with a free destination is never safe.

## 3. On-chain enforceable vs app-level (honest table)

| Protection | Enforced by | Notes |
|---|---|---|
| Tranche cap per period | **Consensus** (script + age lock) | Per vault UTXO — see fragmentation |
| Tranche destination = hot float only | **Consensus** | Stolen hot key cannot redirect |
| Large release needs offline cold key | **Consensus** | 2-of-2 across hot/cold |
| Sweep destination = cold only | **Consensus** | Hot or guardian triggers, nobody redirects |
| Fee siphon bound | **Consensus** | maxFee argument cap |
| Voucher recipient/amount/secret/expiry-refund | **Consensus** | Expiry race as noted |
| Hot-float balance cap | App-level | Plain address balance cannot be capped by consensus; monitor + sweep excess. Inbound deposits can exceed cap between checks |
| Per-user send limits, kill switch | App-level | Existing controls, unchanged |
| Single canonical vault UTXO | App-level/ops | Monitor UTXO count at vault address |
| Release timing/refill decisions | App-level | Script permits; server decides when |
| Who holds guardian/cold keys | Ops | Key ceremony, separation of devices |

Residual risk after deployment: hot float balance (capped, ~300 KAS proposed)
+ one tranche per period into the watched hot address until sweep. Compare
today: entire operator balance, instantly, anywhere.

## 4. Why SilverScript, not Argent (for v1)

SilverScript is the production-released single-contract language
(`silverc` v1.0.0, Sep 2026); Argent is the actor layer above it, still under
active development/audit, compiling down to auditable `.sil`. A single vault
contract does not need multi-actor routing, and the `.sil` source here is
directly inspectable. If vault + voucher escrow later need atomic
multi-contract flows, Argent can wrap these same contracts. The vendored
kaspa-wasm 2.x SDK already exposes the needed surface: `ScriptBuilder`,
introspection opcodes (KIP-10/17), `CovenantBinding` (KIP-20),
`createTransaction` with tx version 1 + `computeBudget`. Note the SDK
**Generator cannot emit covenant outputs** — construction must use
`createTransaction` (documented in the SDK types), which the dry run does.

## 5. Prototype evidence (local, unsigned, no funds moved)

- `silverc` v1.0.0 (official GitHub release tarball) compiles both contracts
  clean: `OperatorVault` 870-byte redeem script (5 entries, dispatch tags in
  artifact), `VoucherEscrowV2` 294 bytes. Reproduce:
  `scripts/compile-covenant-vault.sh` with real pubkeys.
- `scripts/covenant-vault-dryrun.js <artifact>` builds **unsigned,
  mainnet-shaped** release + sweep transactions against a fake UTXO with
  throwaway keys via `createTransaction` v1: witness 954 bytes, mass 11,937,
  SDK fee estimate ≈ 0.0119 KAS at `computeBudget=100` (so the 0.1 KAS
  maxFee ceiling has ample headroom; the actual fee argument is set from the
  estimate at spend time). Policy verdicts printed for allowed release,
  overspend, wrong destination, too-soon, and fee-siphon cases.
- Unit tests (`src/__tests__/covenantVault.test.ts`, mock SDK adapter):
  config validation, enablement gate (off by default; mainnet needs a second
  flag), policy mirror for release/large/sweep/escrow, float monitor,
  script-number/push/witness encoding (args in declaration order + KCC-1
  dispatch tag + redeem push, matching `silverscript-abi`), unsigned tx
  plans with value conservation. Full suite passes.
- Not done, deliberately: no testnet/mainnet broadcast, no real keys, no
  funding. Script execution against consensus (allowed spend confirms,
  blocked spends reject) still needs a canary vault — see deployment steps.
  Local policy mirroring proves our construction logic, not consensus
  acceptance; only a canary spend proves the latter.

## 6. Integration plan (after approval, phased)

1. **Monitor-only**: derive vault address from compiled artifact, watch UTXO
   count/balance/age, alert on fragmentation or float cap breach. No spends.
2. **Release job**: new ops-engine operation kind reusing the write-ahead /
   reconciler pattern (record txid + successor outpoint before broadcast;
   successor tracking in Mongo; idempotency key per period). Construction via
   `createTransaction` v1, signing with hot key, sequence = release period.
3. **Sweep/topUp tooling**: admin commands mirroring `/admin sweep`, guardian
   sweep as a standalone off-server script.
4. **Voucher escrow at claim time** for on-chain redemptions, replacing the
   operator-wallet payout leg where recipient is bound.

`src/wallet/covenantVault.ts` is the seed of this: config, policy mirror,
witness construction, tx plans — behind `COVENANT_VAULT_ENABLED` (default
off) plus `COVENANT_VAULT_ALLOW_MAINNET` (default off). Nothing calls it yet.

## 7. Mainnet deployment steps

1. Balor approves the parameters below; generate/confirm cold + guardian keys
   **off-server** (separate devices), export only x-only pubkeys + addresses.
2. Independent review/audit of `OperatorVault.sil` + construction code
   (script is small; a focused review is realistic). Do not skip for real float.
3. Compile with real constructor args (`scripts/compile-covenant-vault.sh`);
   derive the vault P2SH address; verify it independently with a second tool
   (SDK + explorer/script hash) before sending anything.
4. **Canary vault first**: separate instance, tiny caps (e.g. 5 KAS release,
   short period e.g. 600 DAA), fund ~20 KAS from cold. Exercise every entry
   on mainnet at canary scale: release (allowed), overspend + wrong
   destination + too-soon (must reject), topUp, guardian sweep. This is the
   consensus-acceptance proof local tests cannot give, at bounded cost.
5. Production genesis: fund the production vault address with the approved
   genesis float in **one** UTXO from cold. Record outpoint + artifact hash.
6. Enable monitor-only mode; run one supervised release; then arm the
   release job. Keep `/admin sweep` + kill switch as-is.
7. Rollback at any point: guardian/hot sweep to cold. No other exit needed.

## 8. Approvals Balor must give (exact decisions)

| Decision | Proposed pilot default | Needed from Balor |
|---|---|---|
| Genesis vault float | — (no default; real money) | Amount in KAS to lock in vault at genesis |
| Canary float | 20 KAS, caps 5 KAS / 600 DAA | Approve canary spend + fees (~0.012 KAS/spend) |
| Release cap / period | 200 KAS per 864,000 DAA (~24h) | Confirm vs real daily payout volume for 300-user pilot |
| Large-release cap | 1,000 KAS, hot+cold co-sign | Confirm |
| Hot-float cap / floor | 300 / 50 KAS | Confirm (float = residual blast radius) |
| Max fee ceiling | 0.1 KAS per vault spend | Confirm |
| Min successor | 1 KAS | Confirm |
| Cold address + pubkey | existing `COLD_WALLET_ADDRESS`? | Confirm address; provide x-only pubkey; seed stays offline |
| Guardian pubkey | — | Generate off-server, provide x-only pubkey, decide holder |
| Hot pubkey | derived from operator wallet | Confirm operator address is the pinned float |
| Voucher expiry default | — | e.g. 30 days, if escrow v2 adopted |

Until those are given: branch stays unmerged, flags stay off, no funds move.
