import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshRequire } from './helpers/loader';
import { decryptMnemonic } from '../utils/crypto.utils';

/**
 * Regression test against the REAL vendored kaspa-wasm SDK (no mocks):
 * wallet generation crashed live with
 * "[WALLET_GEN_ERROR] TypeError: privateKey.toKeypair is not a function"
 * because XPrv.privateKey is a hex string in kaspa-wasm 2.0.1.
 */
describe('wallet generation (real vendored Kaspa SDK)', () => {
  const TEST_KEY = 'unit-test-encryption-key-0123456789';
  const saved: Record<string, string | undefined> = {};
  let service: any;

  before(() => {
    for (const key of ['KASPA_NETWORK', 'ENCRYPTION_KEY']) saved[key] = process.env[key];
    process.env.KASPA_NETWORK = 'mainnet';
    process.env.ENCRYPTION_KEY = TEST_KEY;
    service = freshRequire('wallet/kaspa.service').KaspaService;
  });

  after(() => {
    for (const key of ['KASPA_NETWORK', 'ENCRYPTION_KEY']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('generateWallet produces a valid kaspa: mainnet address', async () => {
    const { publicKey, secret } = await service.generateWallet();
    assert.match(publicKey, /^kaspa:q[0-9a-z]{60,}$/);
    assert.equal(secret.trim().split(/\s+/).length, 12);
  });

  it('createEncryptedWallet address is valid and mnemonic decrypts with ENCRYPTION_KEY', async () => {
    const { address, encryptedSeed } = await service.createEncryptedWallet();
    assert.match(address, /^kaspa:q[0-9a-z]{60,}$/);
    assert.equal(encryptedSeed.split(':').length, 3);
    const mnemonic = decryptMnemonic(encryptedSeed, TEST_KEY);
    assert.equal(mnemonic.trim().split(/\s+/).length, 12);
    // Decrypted mnemonic must derive back to the same address (real SDK).
    const kaspa = require('../../vendor/kaspa/kaspa');
    const bip39 = require('bip39');
    const seed = bip39.mnemonicToSeedSync(mnemonic).toString('hex');
    const derived = new kaspa.XPrv(seed)
      .derivePath("m/44'/111111'/0'/0/0")
      .toPrivateKey()
      .toKeypair()
      .toAddress('mainnet')
      .toString();
    assert.equal(derived, address);
  });
});
