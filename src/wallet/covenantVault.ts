/**
 * Covenant operator vault — integration module (DISABLED by default).
 *
 * This module does NOT touch any live money path. Nothing in the ops engine,
 * payments, vouchers, or admin sweep calls it. It exists so the covenant
 * design in contracts/OperatorVault.sil + contracts/VoucherEscrowV2.sil can
 * be unit-tested, dry-run constructed (unsigned, never broadcast), and
 * reviewed before anyone funds a vault.
 *
 * Two layers:
 *  1. Pure policy logic mirroring the SilverScript rules exactly, so the
 *     server can pre-flight a spend and explain a rejection in plain words
 *     instead of discovering it as a consensus script failure.
 *  2. Script / witness / transaction-plan construction against an injected
 *     SDK adapter (the vendored kaspa-wasm 2.x surface). Tests inject a mock;
 *     production wiring, when approved, injects the real SDK. Covenant
 *     outputs cannot go through the SDK Generator (it does not support
 *     covenant bindings) — construction must use createTransaction with
 *     transaction version 1.
 *
 * Enablement: COVENANT_VAULT_ENABLED=1 is necessary but not sufficient.
 * assertCovenantVaultEnabled() also refuses mainnet unless
 * COVENANT_VAULT_ALLOW_MAINNET=1 is set separately, so flipping one flag in
 * a mainnet deployment can never arm this by accident.
 */

import { addressMatchesNetwork, normalizeNetworkId } from "../utils/network";
import { kasToSompi } from "../utils/sompi";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface CovenantVaultConfig {
  network: string;
  /** Pinned hot-float address (the existing operator wallet address). */
  hotAddress: string;
  /** Pinned cold address. Its seed must never be on this server. */
  coldAddress: string;
  /** x-only pubkeys (32-byte hex) baked into the redeem script. */
  hotPubKeyHex: string;
  coldPubKeyHex: string;
  guardianPubKeyHex: string;
  /** Max sompi per routine release (hot key alone). */
  releaseCapSompi: bigint;
  /** Max sompi per co-signed large release (hot + cold). */
  largeCapSompi: bigint;
  /** Minimum UTXO age (DAA score units) between routine releases. 864000 ~= 24h at 10 BPS. */
  releasePeriodDaa: bigint;
  /** Upper bound on the fee argument any vault spend may burn. */
  maxFeeSompi: bigint;
  /** Successor vault UTXO must be at least this large (no dust vaults). */
  minSuccessorSompi: bigint;
  /** App-level hot-float ceiling: above this, sweep excess to cold/vault. */
  hotFloatCapSompi: bigint;
  /** App-level hot-float floor: below this, request a release tranche. */
  hotFloatFloorSompi: bigint;
}

const HEX32 = /^[0-9a-fA-F]{64}$/;

function parseKas(env: Record<string, string | undefined>, name: string, fallbackKas: string): bigint {
  const raw = env[name];
  if (raw && raw.trim()) {
    try {
      return kasToSompi(raw.trim());
    } catch {
      throw new Error(`${name} is not a valid KAS amount: ${raw}`);
    }
  }
  return kasToSompi(fallbackKas);
}

function parsePubKey(env: Record<string, string | undefined>, name: string): string {
  const raw = (env[name] || "").trim().toLowerCase();
  if (!HEX32.test(raw)) throw new Error(`${name} must be a 32-byte x-only public key in hex.`);
  return raw;
}

/**
 * Reads COVENANT_VAULT_* config. Throws with a precise message on anything
 * missing or inconsistent — a misconfigured vault must fail loud at startup
 * of the (future) vault job, never silently fall back to hot-wallet rules.
 *
 * Pilot defaults mirror the existing app limits (100 KAS/tx, 200 KAS/day):
 * one 200 KAS tranche per day, 1000 KAS co-signed ceiling, 300 KAS float cap.
 * These are placeholders for Balor's explicit approval, not recommendations
 * to fund at without checking real payout volume.
 */
export function readCovenantVaultConfig(
  env: Record<string, string | undefined> = process.env
): CovenantVaultConfig {
  const network = normalizeNetworkId(env.KASPA_NETWORK || "mainnet");
  const hotAddress = (env.COVENANT_VAULT_HOT_ADDRESS || env.OPERATOR_WALLET_ADDRESS || "").trim();
  const coldAddress = (env.COVENANT_VAULT_COLD_ADDRESS || env.COLD_WALLET_ADDRESS || "").trim();
  if (!hotAddress || !addressMatchesNetwork(hotAddress, network)) {
    throw new Error("COVENANT_VAULT_HOT_ADDRESS (or OPERATOR_WALLET_ADDRESS) must be a valid address for the configured network.");
  }
  if (!coldAddress || !addressMatchesNetwork(coldAddress, network)) {
    throw new Error("COVENANT_VAULT_COLD_ADDRESS (or COLD_WALLET_ADDRESS) must be a valid address for the configured network.");
  }
  if (hotAddress.toLowerCase() === coldAddress.toLowerCase()) {
    throw new Error("Hot and cold addresses must differ — a vault that sweeps to the hot wallet protects nothing.");
  }

  const cfg: CovenantVaultConfig = {
    network,
    hotAddress,
    coldAddress,
    hotPubKeyHex: parsePubKey(env, "COVENANT_VAULT_HOT_PUBKEY"),
    coldPubKeyHex: parsePubKey(env, "COVENANT_VAULT_COLD_PUBKEY"),
    guardianPubKeyHex: parsePubKey(env, "COVENANT_VAULT_GUARDIAN_PUBKEY"),
    releaseCapSompi: parseKas(env, "COVENANT_VAULT_RELEASE_CAP_KAS", "200"),
    largeCapSompi: parseKas(env, "COVENANT_VAULT_LARGE_CAP_KAS", "1000"),
    releasePeriodDaa: BigInt(env.COVENANT_VAULT_RELEASE_PERIOD_DAA || "864000"),
    // Ceiling, not target: the actual fee arg is set from the SDK fee
    // estimate at spend time. Covenant script mass makes vault spends
    // pricier than plain P2PK sends; 0.1 KAS/day of bounded fee siphon is
    // trivial next to the tranche cap it protects.
    maxFeeSompi: parseKas(env, "COVENANT_VAULT_MAX_FEE_KAS", "0.1"),
    minSuccessorSompi: parseKas(env, "COVENANT_VAULT_MIN_SUCCESSOR_KAS", "1"),
    hotFloatCapSompi: parseKas(env, "COVENANT_VAULT_HOT_FLOAT_CAP_KAS", "300"),
    hotFloatFloorSompi: parseKas(env, "COVENANT_VAULT_HOT_FLOAT_FLOOR_KAS", "50"),
  };

  if (cfg.releasePeriodDaa <= 0n || cfg.releasePeriodDaa >= 2n ** 32n) {
    throw new Error("COVENANT_VAULT_RELEASE_PERIOD_DAA must be in (0, 2^32).");
  }
  if (cfg.largeCapSompi < cfg.releaseCapSompi) {
    throw new Error("Large-release cap must be at least the routine release cap.");
  }
  if (cfg.hotFloatFloorSompi >= cfg.hotFloatCapSompi) {
    throw new Error("Hot-float floor must be below the hot-float cap.");
  }
  const keys = [cfg.hotPubKeyHex, cfg.coldPubKeyHex, cfg.guardianPubKeyHex];
  if (new Set(keys).size !== keys.length) {
    throw new Error("Hot, cold, and guardian public keys must all differ.");
  }
  return cfg;
}

export function covenantVaultEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.COVENANT_VAULT_ENABLED === "1";
}

/** Hard gate for any future live wiring. Default: everything throws. */
export function assertCovenantVaultEnabled(env: Record<string, string | undefined> = process.env): void {
  if (!covenantVaultEnabled(env)) {
    throw new Error("Covenant vault is disabled (set COVENANT_VAULT_ENABLED=1 to arm it).");
  }
  const network = normalizeNetworkId(env.KASPA_NETWORK || "mainnet");
  if (network === "mainnet" && env.COVENANT_VAULT_ALLOW_MAINNET !== "1") {
    throw new Error(
      "Covenant vault refuses mainnet without COVENANT_VAULT_ALLOW_MAINNET=1. " +
        "Funding a mainnet vault requires Balor's explicit approval of caps, keys, and genesis float."
    );
  }
}

// ---------------------------------------------------------------------------
// Pure policy mirror of contracts/OperatorVault.sil
// ---------------------------------------------------------------------------

export type VaultRejectReason =
  | "NON_POSITIVE_AMOUNT"
  | "OVER_RELEASE_CAP"
  | "OVER_LARGE_CAP"
  | "TOO_SOON"
  | "WRONG_DESTINATION"
  | "FEE_TOO_HIGH"
  | "NON_POSITIVE_FEE"
  | "INSUFFICIENT_VAULT_BALANCE"
  | "DUST_SUCCESSOR"
  | "WRONG_OUTPUT_SHAPE"
  | "MISSING_COSIGN";

export type PolicyResult = { ok: true } | { ok: false; reason: VaultRejectReason; detail: string };

const ok: PolicyResult = { ok: true };
function reject(reason: VaultRejectReason, detail: string): PolicyResult {
  return { ok: false, reason, detail };
}

export interface TrancheRequest {
  vaultBalanceSompi: bigint;
  amountSompi: bigint;
  feeSompi: bigint;
  destinationAddress: string;
  /** Age of the vault UTXO in DAA units (current DAA - UTXO block DAA). */
  utxoAgeDaa: bigint;
  /** True only when the offline cold key has co-signed (largeRelease). */
  coldCoSigned?: boolean;
}

function checkTranche(cfg: CovenantVaultConfig, req: TrancheRequest, cap: bigint, capReason: VaultRejectReason): PolicyResult {
  if (req.amountSompi <= 0n) return reject("NON_POSITIVE_AMOUNT", "Amount must be positive.");
  if (req.amountSompi > cap) return reject(capReason, `Amount ${req.amountSompi} exceeds cap ${cap} sompi.`);
  if (req.feeSompi <= 0n) return reject("NON_POSITIVE_FEE", "Fee must be positive.");
  if (req.feeSompi > cfg.maxFeeSompi) return reject("FEE_TOO_HIGH", `Fee ${req.feeSompi} exceeds max fee ${cfg.maxFeeSompi} sompi.`);
  if (req.destinationAddress.trim().toLowerCase() !== cfg.hotAddress.toLowerCase()) {
    return reject("WRONG_DESTINATION", "Vault tranches may only pay the pinned hot-float address.");
  }
  const change = req.vaultBalanceSompi - req.amountSompi - req.feeSompi;
  if (change < 0n) return reject("INSUFFICIENT_VAULT_BALANCE", "Vault balance cannot cover amount + fee.");
  if (change > 0n && change < cfg.minSuccessorSompi) {
    return reject("DUST_SUCCESSOR", "Remainder would leave a dust successor vault UTXO; sweep or adjust the amount.");
  }
  return ok;
}

/** Routine release: hot key alone, capped, rate-limited by UTXO age, pinned destination. */
export function evaluateRelease(cfg: CovenantVaultConfig, req: TrancheRequest): PolicyResult {
  if (req.utxoAgeDaa < cfg.releasePeriodDaa) {
    return reject("TOO_SOON", `Vault UTXO age ${req.utxoAgeDaa} DAA is below the release period ${cfg.releasePeriodDaa} DAA.`);
  }
  return checkTranche(cfg, req, cfg.releaseCapSompi, "OVER_RELEASE_CAP");
}

/** Large release: no age limit, higher cap, but the cold key must co-sign. */
export function evaluateLargeRelease(cfg: CovenantVaultConfig, req: TrancheRequest): PolicyResult {
  if (!req.coldCoSigned) return reject("MISSING_COSIGN", "Large release requires the offline cold key to co-sign.");
  return checkTranche(cfg, req, cfg.largeCapSompi, "OVER_LARGE_CAP");
}

/** Emergency sweep: everything to the pinned cold address, nothing else. */
export function evaluateSweep(
  cfg: CovenantVaultConfig,
  req: { vaultBalanceSompi: bigint; feeSompi: bigint; destinationAddress: string }
): PolicyResult {
  if (req.destinationAddress.trim().toLowerCase() !== cfg.coldAddress.toLowerCase()) {
    return reject("WRONG_DESTINATION", "Vault sweep may only pay the pinned cold address.");
  }
  if (req.feeSompi <= 0n) return reject("NON_POSITIVE_FEE", "Fee must be positive.");
  if (req.feeSompi > cfg.maxFeeSompi) return reject("FEE_TOO_HIGH", `Fee ${req.feeSompi} exceeds max fee ${cfg.maxFeeSompi} sompi.`);
  if (req.vaultBalanceSompi - req.feeSompi <= 0n) {
    return reject("INSUFFICIENT_VAULT_BALANCE", "Vault balance cannot cover the sweep fee.");
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Hot-float monitor (app-level; consensus cannot cap a plain address balance)
// ---------------------------------------------------------------------------

export type FloatAction =
  | { action: "OK" }
  | { action: "REQUEST_RELEASE"; amountSompi: bigint }
  | { action: "SWEEP_EXCESS"; amountSompi: bigint };

/**
 * The hot float is a plain P2PK wallet so it can pay arbitrary user
 * addresses — which means its balance cap is necessarily app-level
 * (monitoring + sweep), while the vault behind it is consensus-enforced.
 * Inbound user deposits can push the float over cap at any time; this
 * function is the sweep trigger, checked on a schedule and after credits.
 */
export function evaluateHotFloat(cfg: CovenantVaultConfig, floatBalanceSompi: bigint): FloatAction {
  if (floatBalanceSompi > cfg.hotFloatCapSompi) {
    return { action: "SWEEP_EXCESS", amountSompi: floatBalanceSompi - cfg.hotFloatCapSompi };
  }
  if (floatBalanceSompi < cfg.hotFloatFloorSompi) {
    const want = cfg.hotFloatCapSompi - floatBalanceSompi;
    return { action: "REQUEST_RELEASE", amountSompi: want < cfg.releaseCapSompi ? want : cfg.releaseCapSompi };
  }
  return { action: "OK" };
}

// ---------------------------------------------------------------------------
// Voucher escrow policy mirror of contracts/VoucherEscrowV2.sil
// ---------------------------------------------------------------------------

export type EscrowRejectReason =
  | "WRONG_RECIPIENT"
  | "AMOUNT_MISMATCH"
  | "FEE_TOO_HIGH"
  | "NON_POSITIVE_FEE"
  | "NOT_EXPIRED"
  | "SECRET_MISMATCH";

export type EscrowResult = { ok: true } | { ok: false; reason: EscrowRejectReason; detail: string };

export function evaluateVoucherRedeem(args: {
  escrowValueSompi: bigint;
  payoutSompi: bigint;
  feeSompi: bigint;
  maxFeeSompi: bigint;
  destinationAddress: string;
  boundRecipientAddress: string;
  secretMatches: boolean;
}): EscrowResult {
  if (!args.secretMatches) return { ok: false, reason: "SECRET_MISMATCH", detail: "Secret does not match the escrow hash." };
  if (args.destinationAddress.trim().toLowerCase() !== args.boundRecipientAddress.toLowerCase()) {
    return { ok: false, reason: "WRONG_RECIPIENT", detail: "Escrow may only pay its bound recipient." };
  }
  if (args.feeSompi <= 0n) return { ok: false, reason: "NON_POSITIVE_FEE", detail: "Fee must be positive." };
  if (args.feeSompi > args.maxFeeSompi) return { ok: false, reason: "FEE_TOO_HIGH", detail: "Fee exceeds the escrow bound." };
  if (args.payoutSompi !== args.escrowValueSompi - args.feeSompi) {
    return { ok: false, reason: "AMOUNT_MISMATCH", detail: "Payout must be exactly escrow value minus fee." };
  }
  return { ok: true };
}

export function evaluateVoucherRefund(args: {
  nowMs: bigint;
  expiryMs: bigint;
  destinationAddress: string;
  boundRefundAddress: string;
}): EscrowResult {
  if (args.nowMs < args.expiryMs) {
    return { ok: false, reason: "NOT_EXPIRED", detail: "Refund is only valid at or after expiry (HTLC race applies after expiry)." };
  }
  if (args.destinationAddress.trim().toLowerCase() !== args.boundRefundAddress.toLowerCase()) {
    return { ok: false, reason: "WRONG_RECIPIENT", detail: "Refund may only pay its bound refund address." };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Script / witness construction (injected SDK adapter; mockable in tests)
// ---------------------------------------------------------------------------

/** The slice of the vendored kaspa-wasm SDK this module needs. */
export interface CovenantSdkAdapter {
  /** payToScriptHashScript(redeemScriptHex) -> scriptPublicKey object with .script hex. */
  payToScriptHashScript(redeemScriptHex: string): { version: number; script: string };
  /** addressFromScriptPublicKey(spk, network) -> address string. */
  addressFromScriptPublicKey(spk: { version: number; script: string }, network: string): string;
  /** payToAddressScript(address) -> scriptPublicKey object. */
  payToAddressScript(address: string): { version: number; script: string };
}

export interface VaultScriptInfo {
  redeemScriptHex: string;
  scriptPublicKeyHex: string;
  /** P2SH address to fund. Funding this address creates the covenant UTXO. */
  vaultAddress: string;
}

/**
 * Derives the vault P2SH address from the silverc-compiled redeem script.
 * The redeem script is produced offline by silverc with the approved
 * constructor args (keys + caps); this function never invents script bytes.
 */
export function vaultScriptInfo(
  sdk: CovenantSdkAdapter,
  redeemScriptHex: string,
  network: string
): VaultScriptInfo {
  const hex = redeemScriptHex.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Redeem script must be even-length hex (silverc artifact bytecode).");
  }
  const spk = sdk.payToScriptHashScript(hex);
  return {
    redeemScriptHex: hex,
    scriptPublicKeyHex: spk.script,
    vaultAddress: sdk.addressFromScriptPublicKey(spk, network),
  };
}

/** Kaspa script-number encoding: little-endian sign-magnitude, minimal. */
export function encodeScriptNumber(value: bigint): Buffer {
  if (value === 0n) return Buffer.alloc(0);
  const negative = value < 0n;
  let abs = negative ? -value : value;
  const bytes: number[] = [];
  while (abs > 0n) {
    bytes.push(Number(abs & 0xffn));
    abs >>= 8n;
  }
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0x00);
  if (negative) bytes[bytes.length - 1] |= 0x80;
  return Buffer.from(bytes);
}

/** Canonical data push (OP_PUSHBYTES / OP_PUSHDATA1/2/4 as length requires). */
export function encodePush(data: Buffer): Buffer {
  if (data.length === 0) return Buffer.from([0x00]); // OP_0
  if (data.length === 1 && data[0] >= 1 && data[0] <= 16) return Buffer.from([0x50 + data[0]]); // OP_1..OP_16
  if (data.length < 0x4c) return Buffer.concat([Buffer.from([data.length]), data]);
  if (data.length <= 0xff) return Buffer.concat([Buffer.from([0x4c, data.length]), data]);
  if (data.length <= 0xffff) {
    const len = Buffer.alloc(2);
    len.writeUInt16LE(data.length);
    return Buffer.concat([Buffer.from([0x4d]), len, data]);
  }
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from([0x4e]), len, data]);
}

export type WitnessArg = { kind: "sig"; hex: string } | { kind: "int"; value: bigint } | { kind: "bytes"; hex: string };

/**
 * Builds the entry witness exactly as silverscript-abi's
 * encode_contract_entry_sig_script does: arguments pushed in declaration
 * order, then the 4-byte KCC-1 dispatch tag, then (for P2SH) the redeem
 * script push appended by the caller via payToScriptHashSignatureScript
 * semantics — here appended directly so the full signature script is one hex.
 *
 * Signatures are 65 bytes (64-byte Schnorr + sighash-type byte) as produced
 * by the SDK's createInputSignature. This function never signs anything.
 */
export function buildEntrySignatureScript(args: WitnessArg[], dispatchTagHex: string, redeemScriptHex: string): string {
  if (!/^[0-9a-fA-F]{8}$/.test(dispatchTagHex)) throw new Error("Dispatch tag must be 4 bytes hex (from the silverc artifact).");
  const parts: Buffer[] = [];
  for (const arg of args) {
    if (arg.kind === "int") {
      parts.push(encodePush(encodeScriptNumber(arg.value)));
    } else {
      const data = Buffer.from(arg.hex.replace(/^0x/, ""), "hex");
      if (arg.kind === "sig" && data.length !== 65) {
        throw new Error(`Signature argument must be 65 bytes, got ${data.length}.`);
      }
      parts.push(encodePush(data));
    }
  }
  parts.push(encodePush(Buffer.from(dispatchTagHex, "hex")));
  parts.push(encodePush(Buffer.from(redeemScriptHex.replace(/^0x/, ""), "hex")));
  return Buffer.concat(parts).toString("hex");
}

// ---------------------------------------------------------------------------
// Transaction plans (unsigned; construction + broadcast are future wiring)
// ---------------------------------------------------------------------------

export interface PlannedOutput {
  address: string;
  amountSompi: bigint;
  /** True for the successor vault output (covenant binding required, tx v1). */
  isCovenantSuccessor?: boolean;
}

export interface VaultTxPlan {
  entry: "release" | "largeRelease" | "sweepByHot" | "sweepByGuardian" | "topUp";
  /** Covenant spends must be transaction version 1 (computeBudget + bindings). */
  txVersion: 1;
  outputs: PlannedOutput[];
  feeSompi: bigint;
  /** Input sequence for the vault input: relative DAA lock for release, else final. */
  vaultInputSequence: bigint;
  lockTime: bigint;
}

const SEQUENCE_FINAL = 0xffffffffffffffffn;

export function planRelease(
  cfg: CovenantVaultConfig,
  vaultAddress: string,
  req: TrancheRequest,
  entry: "release" | "largeRelease" = "release"
): VaultTxPlan {
  const verdict = entry === "release" ? evaluateRelease(cfg, req) : evaluateLargeRelease(cfg, req);
  if (!verdict.ok) throw new Error(`Cannot plan ${entry}: ${verdict.reason} — ${verdict.detail}`);
  const change = req.vaultBalanceSompi - req.amountSompi - req.feeSompi;
  const outputs: PlannedOutput[] = [{ address: cfg.hotAddress, amountSompi: req.amountSompi }];
  if (change > 0n) outputs.push({ address: vaultAddress, amountSompi: change, isCovenantSuccessor: true });
  return {
    entry,
    txVersion: 1,
    outputs,
    feeSompi: req.feeSompi,
    // Relative lock: consensus itself enforces the age the script checks.
    vaultInputSequence: entry === "release" ? cfg.releasePeriodDaa : SEQUENCE_FINAL,
    lockTime: 0n,
  };
}

export function planSweep(
  cfg: CovenantVaultConfig,
  req: { vaultBalanceSompi: bigint; feeSompi: bigint; byGuardian?: boolean }
): VaultTxPlan {
  const verdict = evaluateSweep(cfg, { ...req, destinationAddress: cfg.coldAddress });
  if (!verdict.ok) throw new Error(`Cannot plan sweep: ${verdict.reason} — ${verdict.detail}`);
  return {
    entry: req.byGuardian ? "sweepByGuardian" : "sweepByHot",
    txVersion: 1,
    outputs: [{ address: cfg.coldAddress, amountSompi: req.vaultBalanceSompi - req.feeSompi }],
    feeSompi: req.feeSompi,
    vaultInputSequence: SEQUENCE_FINAL,
    lockTime: 0n,
  };
}
