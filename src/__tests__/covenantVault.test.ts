import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertCovenantVaultEnabled,
  buildEntrySignatureScript,
  covenantVaultEnabled,
  encodePush,
  encodeScriptNumber,
  evaluateHotFloat,
  evaluateLargeRelease,
  evaluateRelease,
  evaluateSweep,
  evaluateVoucherRedeem,
  evaluateVoucherRefund,
  planRelease,
  planSweep,
  readCovenantVaultConfig,
  vaultScriptInfo,
  CovenantSdkAdapter,
} from '../wallet/covenantVault';

// Well-known throwaway test keys (secp256k1 generator multiples). Never fund.
const HOT_PK = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const COLD_PK = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const GUARDIAN_PK = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';
const HOT_ADDR = 'kaspa:qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes4ypce9sf';
const COLD_ADDR = 'kaspa:qrrqglu5g8kh6mfsg4qxa9wq0nv9cauwfwxw70984wkqnw2uwz0w23n3jj3wt';
const VAULT_ADDR = 'kaspa:pqp38l4w6p0cex08c7vqxynu8kxsxd37wavkfztggdl34dyju69p7dglhmnws';
const KAS = 100_000_000n;

function env(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    KASPA_NETWORK: 'mainnet',
    OPERATOR_WALLET_ADDRESS: HOT_ADDR,
    COLD_WALLET_ADDRESS: COLD_ADDR,
    COVENANT_VAULT_HOT_PUBKEY: HOT_PK,
    COVENANT_VAULT_COLD_PUBKEY: COLD_PK,
    COVENANT_VAULT_GUARDIAN_PUBKEY: GUARDIAN_PK,
    ...overrides,
  };
}

const cfg = readCovenantVaultConfig(env());
const baseReq = {
  vaultBalanceSompi: 500n * KAS,
  amountSompi: 200n * KAS,
  feeSompi: 1_000_000n, // 0.01 KAS
  destinationAddress: HOT_ADDR,
  utxoAgeDaa: 864_000n,
};

describe('covenant vault config + enablement gate', () => {
  it('defaults: 200 KAS/day tranche, 1000 KAS co-signed cap, 300 KAS float cap', () => {
    assert.equal(cfg.releaseCapSompi, 200n * KAS);
    assert.equal(cfg.largeCapSompi, 1000n * KAS);
    assert.equal(cfg.releasePeriodDaa, 864_000n);
    assert.equal(cfg.hotFloatCapSompi, 300n * KAS);
  });

  it('is OFF by default and refuses mainnet without the second flag', () => {
    assert.equal(covenantVaultEnabled({}), false);
    assert.throws(() => assertCovenantVaultEnabled({}), /disabled/);
    assert.throws(
      () => assertCovenantVaultEnabled({ COVENANT_VAULT_ENABLED: '1', KASPA_NETWORK: 'mainnet' }),
      /refuses mainnet/
    );
    assert.doesNotThrow(() =>
      assertCovenantVaultEnabled({ COVENANT_VAULT_ENABLED: '1', KASPA_NETWORK: 'mainnet', COVENANT_VAULT_ALLOW_MAINNET: '1' })
    );
  });

  it('rejects identical keys and hot==cold', () => {
    assert.throws(() => readCovenantVaultConfig(env({ COVENANT_VAULT_COLD_PUBKEY: HOT_PK })), /must all differ/);
    assert.throws(() => readCovenantVaultConfig(env({ COLD_WALLET_ADDRESS: HOT_ADDR })), /must differ/);
    assert.throws(() => readCovenantVaultConfig(env({ COVENANT_VAULT_HOT_PUBKEY: 'xyz' })), /32-byte/);
  });
});

describe('release policy mirror (OperatorVault.release)', () => {
  it('allows a capped tranche to the pinned hot address after the period', () => {
    assert.equal(evaluateRelease(cfg, baseReq).ok, true);
  });
  it('blocks overspend above the tranche cap', () => {
    const r = evaluateRelease(cfg, { ...baseReq, amountSompi: 201n * KAS });
    assert.equal(r.ok, false);
    assert.equal((r as any).reason, 'OVER_RELEASE_CAP');
  });
  it('blocks a second tranche before the period elapses', () => {
    const r = evaluateRelease(cfg, { ...baseReq, utxoAgeDaa: 863_999n });
    assert.equal((r as any).reason, 'TOO_SOON');
  });
  it('blocks wrong destination even with a valid amount', () => {
    const r = evaluateRelease(cfg, { ...baseReq, destinationAddress: COLD_ADDR });
    assert.equal((r as any).reason, 'WRONG_DESTINATION');
  });
  it('blocks fee siphoning above maxFee', () => {
    const r = evaluateRelease(cfg, { ...baseReq, feeSompi: cfg.maxFeeSompi + 1n });
    assert.equal((r as any).reason, 'FEE_TOO_HIGH');
  });
  it('blocks leaving a dust successor', () => {
    const r = evaluateRelease(cfg, { ...baseReq, vaultBalanceSompi: 200n * KAS + 1_000_000n + 500n });
    assert.equal((r as any).reason, 'DUST_SUCCESSOR');
  });
  it('allows a terminal tranche that empties the vault exactly', () => {
    const r = evaluateRelease(cfg, { ...baseReq, vaultBalanceSompi: 200n * KAS + 1_000_000n });
    assert.equal(r.ok, true);
  });
});

describe('large release + sweep policy', () => {
  it('large release needs the cold co-sign', () => {
    const req = { ...baseReq, amountSompi: 900n * KAS, vaultBalanceSompi: 2000n * KAS, utxoAgeDaa: 0n };
    assert.equal((evaluateLargeRelease(cfg, req) as any).reason, 'MISSING_COSIGN');
    assert.equal(evaluateLargeRelease(cfg, { ...req, coldCoSigned: true }).ok, true);
    assert.equal(
      (evaluateLargeRelease(cfg, { ...req, amountSompi: 1001n * KAS, coldCoSigned: true }) as any).reason,
      'OVER_LARGE_CAP'
    );
  });
  it('sweep only to pinned cold', () => {
    assert.equal(evaluateSweep(cfg, { vaultBalanceSompi: 500n * KAS, feeSompi: 1_000_000n, destinationAddress: COLD_ADDR }).ok, true);
    assert.equal(
      (evaluateSweep(cfg, { vaultBalanceSompi: 500n * KAS, feeSompi: 1_000_000n, destinationAddress: HOT_ADDR }) as any).reason,
      'WRONG_DESTINATION'
    );
  });
});

describe('hot float monitor (app-level cap)', () => {
  it('sweeps excess, requests release below floor, else OK', () => {
    assert.deepEqual(evaluateHotFloat(cfg, 450n * KAS), { action: 'SWEEP_EXCESS', amountSompi: 150n * KAS });
    assert.deepEqual(evaluateHotFloat(cfg, 10n * KAS), { action: 'REQUEST_RELEASE', amountSompi: 200n * KAS });
    assert.deepEqual(evaluateHotFloat(cfg, 150n * KAS), { action: 'OK' });
  });
});

describe('voucher escrow policy mirror (VoucherEscrowV2)', () => {
  const redeem = {
    escrowValueSompi: 50n * KAS,
    payoutSompi: 50n * KAS - 1_000_000n,
    feeSompi: 1_000_000n,
    maxFeeSompi: cfg.maxFeeSompi,
    destinationAddress: HOT_ADDR,
    boundRecipientAddress: HOT_ADDR,
    secretMatches: true,
  };
  it('allows exact bound payout; blocks redirect, skim, wrong secret', () => {
    assert.equal(evaluateVoucherRedeem(redeem).ok, true);
    assert.equal((evaluateVoucherRedeem({ ...redeem, destinationAddress: COLD_ADDR }) as any).reason, 'WRONG_RECIPIENT');
    assert.equal((evaluateVoucherRedeem({ ...redeem, payoutSompi: 49n * KAS }) as any).reason, 'AMOUNT_MISMATCH');
    assert.equal((evaluateVoucherRedeem({ ...redeem, secretMatches: false }) as any).reason, 'SECRET_MISMATCH');
  });
  it('refund only at/after expiry to bound refund address', () => {
    const base = { expiryMs: 1_893_456_000_000n, destinationAddress: COLD_ADDR, boundRefundAddress: COLD_ADDR };
    assert.equal((evaluateVoucherRefund({ ...base, nowMs: base.expiryMs - 1n }) as any).reason, 'NOT_EXPIRED');
    assert.equal(evaluateVoucherRefund({ ...base, nowMs: base.expiryMs }).ok, true);
  });
});

describe('script + witness construction with a mock SDK', () => {
  const mockSdk: CovenantSdkAdapter = {
    payToScriptHashScript: (hex) => ({ version: 0, script: `aa20${'ab'.repeat(32)}87` }),
    addressFromScriptPublicKey: (_spk, network) => (network === 'mainnet' ? VAULT_ADDR : 'kaspatest:pqmock'),
    payToAddressScript: () => ({ version: 0, script: `20${HOT_PK}ac` }),
  };

  it('derives vault address info from compiled redeem script hex', () => {
    const info = vaultScriptInfo(mockSdk, '76a91488ac', 'mainnet');
    assert.equal(info.vaultAddress, VAULT_ADDR);
    assert.match(info.scriptPublicKeyHex, /^aa20[0-9a-f]{64}87$/);
    assert.throws(() => vaultScriptInfo(mockSdk, 'zz', 'mainnet'), /hex/);
  });

  it('encodes script numbers and pushes canonically', () => {
    assert.equal(encodeScriptNumber(0n).length, 0);
    assert.equal(encodeScriptNumber(17n).toString('hex'), '11');
    assert.equal(encodeScriptNumber(200n * KAS).toString('hex'), '00c817a804'); // 20_000_000_000 LE
    assert.equal(encodePush(Buffer.from([0x11])).toString('hex'), '0111');
    assert.equal(encodePush(Buffer.alloc(0)).toString('hex'), '00');
    assert.equal(encodePush(Buffer.alloc(80, 0xab)).subarray(0, 2).toString('hex'), '4c50'); // PUSHDATA1
  });

  it('builds entry witness: args in order, dispatch tag, redeem script', () => {
    const sig = 'cd'.repeat(65);
    const redeem = '76a91488ac';
    const script = buildEntrySignatureScript(
      [
        { kind: 'sig', hex: sig },
        { kind: 'int', value: 200n * KAS },
        { kind: 'int', value: 1_000_000n },
      ],
      'b674a825', // OperatorVault.release dispatch tag from silverc artifact
      redeem
    );
    // push65 sig | push5 amount | push3 fee | push4 tag | push5 redeem
    assert.ok(script.startsWith(`41${sig}`));
    assert.ok(script.includes('0500c817a804'));
    assert.ok(script.includes('0340420f')); // 1_000_000 LE
    assert.ok(script.endsWith(`04b674a82505${redeem}`));
    assert.throws(
      () => buildEntrySignatureScript([{ kind: 'sig', hex: 'abcd' }], 'b674a825', redeem),
      /65 bytes/
    );
  });
});

describe('unsigned transaction plans', () => {
  it('release plan: v1, hot tranche + covenant successor, sequence = period', () => {
    const plan = planRelease(cfg, VAULT_ADDR, baseReq);
    assert.equal(plan.txVersion, 1);
    assert.equal(plan.vaultInputSequence, 864_000n);
    assert.deepEqual(plan.outputs, [
      { address: HOT_ADDR, amountSompi: 200n * KAS },
      { address: VAULT_ADDR, amountSompi: 500n * KAS - 200n * KAS - 1_000_000n, isCovenantSuccessor: true },
    ]);
    const total = plan.outputs.reduce((s, o) => s + o.amountSompi, 0n) + plan.feeSompi;
    assert.equal(total, baseReq.vaultBalanceSompi); // value conservation
  });
  it('plan refuses policy violations instead of constructing them', () => {
    assert.throws(() => planRelease(cfg, VAULT_ADDR, { ...baseReq, amountSompi: 999n * KAS }), /OVER_RELEASE_CAP/);
    assert.throws(() => planRelease(cfg, VAULT_ADDR, { ...baseReq, destinationAddress: COLD_ADDR }), /WRONG_DESTINATION/);
  });
  it('sweep plan: single cold output, guardian entry selectable', () => {
    const plan = planSweep(cfg, { vaultBalanceSompi: 500n * KAS, feeSompi: 1_000_000n, byGuardian: true });
    assert.equal(plan.entry, 'sweepByGuardian');
    assert.deepEqual(plan.outputs, [{ address: COLD_ADDR, amountSompi: 500n * KAS - 1_000_000n }]);
  });
});
