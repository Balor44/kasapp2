#!/usr/bin/env node
/**
 * Covenant vault DRY RUN — unsigned transaction construction only.
 *
 * Builds mainnet-shaped release/sweep transactions against a FAKE vault UTXO
 * (invented outpoint, throwaway test keys) using the vendored kaspa-wasm SDK
 * createTransaction (tx version 1), and prints mass/fee estimates plus the
 * policy verdicts for allowed and blocked spends.
 *
 * It never connects to a node, never signs with a real key, and never
 * broadcasts. The signature script is filled with dummy bytes of the correct
 * length purely so mass estimation sees a realistic witness size.
 *
 * Usage:
 *   npm run build
 *   node scripts/covenant-vault-dryrun.js <OperatorVault.json artifact from silverc>
 */
'use strict';

const fs = require('fs');
global.WebSocket = require('isomorphic-ws');
const rawKaspa = require('../vendor/kaspa/kaspa');
const kaspa = rawKaspa.default || rawKaspa;
const {
  readCovenantVaultConfig,
  evaluateRelease,
  planRelease,
  planSweep,
  buildEntrySignatureScript,
} = require('../dist/wallet/covenantVault');

const artifactPath = process.argv[2];
if (!artifactPath) {
  console.error('Usage: node scripts/covenant-vault-dryrun.js <OperatorVault.json>');
  process.exit(2);
}
const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
const contract = artifact.contracts.OperatorVault;
const redeemHex = Buffer.from(contract.compiled.bytecode).toString('hex');
const releaseTag = contract.entries.release.dispatch_tag;

// Throwaway keys 1/2/3 — public test vectors, never fund these addresses.
const key = (n) => new kaspa.PrivateKey('0'.repeat(63) + n);
const hotAddr = key('1').toKeypair().toAddress('mainnet').toString();
const coldAddr = key('2').toKeypair().toAddress('mainnet').toString();

const cfg = readCovenantVaultConfig({
  KASPA_NETWORK: 'mainnet',
  OPERATOR_WALLET_ADDRESS: hotAddr,
  COLD_WALLET_ADDRESS: coldAddr,
  COVENANT_VAULT_HOT_PUBKEY: key('1').toKeypair().xOnlyPublicKey,
  COVENANT_VAULT_COLD_PUBKEY: key('2').toKeypair().xOnlyPublicKey,
  COVENANT_VAULT_GUARDIAN_PUBKEY: key('3').toKeypair().xOnlyPublicKey,
});

const vaultSpk = kaspa.payToScriptHashScript(redeemHex);
const vaultAddr = kaspa.addressFromScriptPublicKey(vaultSpk, 'mainnet').toString();
const KAS = 100_000_000n;
const vaultBalance = 500n * KAS;
const fee = 1_000_000n; // 0.01 KAS placeholder; real fee set from estimate below

console.log('=== Covenant vault dry run (unsigned, fake UTXO, no broadcast) ===');
console.log(`redeem script : ${redeemHex.length / 2} bytes`);
console.log(`vault address : ${vaultAddr}  (derived from the supplied artifact — dummy keys)`);
console.log(`hot float     : ${hotAddr}  (throwaway test key)`);
console.log(`cold          : ${coldAddr}  (throwaway test key)`);
console.log(`caps          : release ${cfg.releaseCapSompi / KAS} KAS / ${cfg.releasePeriodDaa} DAA, large ${cfg.largeCapSompi / KAS} KAS co-signed, maxFee ${cfg.maxFeeSompi} sompi`);

function buildUnsigned(plan) {
  const fakeUtxo = {
    address: vaultAddr,
    outpoint: { transactionId: '11'.repeat(32), index: 0 },
    amount: vaultBalance,
    scriptPublicKey: vaultSpk,
    blockDaaScore: 474_165_565n, // Toccata activation DAA; arbitrary for a fake UTXO
    isCoinbase: false,
  };
  // Generator cannot emit covenant outputs; createTransaction v1 is the route.
  const tx = kaspa.createTransaction(
    [fakeUtxo],
    plan.outputs.map((o) => ({ address: o.address, amount: o.amountSompi })),
    plan.feeSompi,
    undefined,
    { type: 'computeBudget', value: 100 },
    1
  );
  tx.inputs[0].sequence = plan.vaultInputSequence;
  // Dummy witness of realistic size for mass estimation. NOT a signature.
  tx.inputs[0].signatureScript = buildEntrySignatureScript(
    [
      { kind: 'sig', hex: 'ab'.repeat(65) },
      { kind: 'int', value: 200n * KAS },
      { kind: 'int', value: fee },
    ],
    releaseTag,
    redeemHex
  );
  return tx;
}

const req = {
  vaultBalanceSompi: vaultBalance,
  amountSompi: 200n * KAS,
  feeSompi: fee,
  destinationAddress: hotAddr,
  utxoAgeDaa: cfg.releasePeriodDaa,
};

for (const [label, plan] of [
  ['release 200 KAS -> hot float (+ successor vault)', planRelease(cfg, vaultAddr, req)],
  ['sweep all -> cold', planSweep(cfg, { vaultBalanceSompi: vaultBalance, feeSompi: fee })],
]) {
  const tx = buildUnsigned(plan);
  const mass = kaspa.calculateTransactionMass('mainnet', tx, 1);
  const feeEstimate = kaspa.calculateTransactionFee('mainnet', tx, 1);
  console.log(`\n--- ${label}`);
  console.log(`tx version ${tx.version}, outputs ${plan.outputs.map((o) => `${o.amountSompi / KAS} KAS -> ${o.address.slice(0, 18)}…`).join(' | ')}`);
  console.log(`sequence ${plan.vaultInputSequence}, witness ${tx.inputs[0].signatureScript.length / 2} bytes, mass ${mass}, SDK fee estimate ${feeEstimate} sompi (${Number(feeEstimate) / 1e8} KAS at computeBudget=100)`);
  console.log('unsigned: signatureScript contains dummy bytes; nothing was signed or broadcast.');
}

console.log('\n--- policy verdicts (mirror of the on-chain script rules)');
const cases = [
  ['allowed release', req],
  ['overspend 201 KAS', { ...req, amountSompi: 201n * KAS }],
  ['wrong destination (cold instead of hot)', { ...req, destinationAddress: coldAddr }],
  ['too soon (age 100 DAA)', { ...req, utxoAgeDaa: 100n }],
  ['fee siphon 1 KAS', { ...req, feeSompi: 1n * KAS }],
];
for (const [label, r] of cases) {
  const v = evaluateRelease(cfg, r);
  console.log(`${label}: ${v.ok ? 'ALLOW' : `BLOCK (${v.reason})`}`);
}
