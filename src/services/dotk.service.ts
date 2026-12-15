import axios from 'axios';

/**
 * dotk (.k) name resolution.
 *
 * @dotk/sdk is ESM-only (Node >=22.12); this service is CommonJS, so we use
 * the documented REST directory directly: https://api.dotk.name/v1
 * The directory is a hint, not authority, so every answer is validated here
 * and fails closed: the registry covenant id is pinned to the mainnet
 * deployment, the echoed name must match what was asked, the payee must be a
 * well-formed mainnet Kaspa address, and subname payees are decoded and
 * judged locally (scheme, length, non-zero payload, curve point).
 * Callers re-resolve immediately before signing and compare with the address
 * shown at PIN confirmation; a mismatch aborts the send.
 */

export const DOTK_API_BASE = process.env.DOTK_API_BASE || 'https://api.dotk.name/v1';
export const DOTK_REGISTRY_COVENANT_ID =
  'ee2128c03dfac7f6d74734bb3c879bd999434c47a55945b8a6daae2a1e4a21de';

export type DotkHttpGet = (url: string) => Promise<{ status: number; data: any }>;

const defaultHttpGet: DotkHttpGet = async (url) => {
  const res = await axios.get(url, {
    timeout: 8000,
    headers: { Accept: 'application/json', 'User-Agent': 'Kasapp/1.0' },
    validateStatus: () => true,
  });
  return { status: res.status, data: res.data };
};

export interface ParsedDotkName {
  /** Full display form, e.g. alice.k or bob.alice.k */
  display: string;
  /** Parent (registered) bare name, e.g. alice */
  parent: string;
  /** Subname label, e.g. bob (may itself contain dots), or null */
  label: string | null;
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** Strictly parse alice.k / bob.alice.k. Returns null for anything else. */
export function parseDotkName(input: string): ParsedDotkName | null {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw.endsWith('.k')) return null;
  const body = raw.slice(0, -2);
  if (!body || body.length > 96) return null;
  const lastDot = body.lastIndexOf('.');
  const parent = lastDot === -1 ? body : body.slice(lastDot + 1);
  const label = lastDot === -1 ? null : body.slice(0, lastDot);
  if (!NAME_RE.test(parent) || parent === 'k') return null;
  if (label !== null) {
    if (!label || label.length > 64) return null;
    for (const part of label.split('.')) {
      if (!NAME_RE.test(part) || part === 'k') return null;
    }
  }
  return { display: raw, parent, label };
}

export function isDotkName(input: string): boolean {
  return parseDotkName(input) !== null;
}

const ADDRESS_RE = /^kaspa:[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{61,63}$/;

export function isValidKaspaAddress(address: unknown): address is string {
  return typeof address === 'string' && ADDRESS_RE.test(address.trim().toLowerCase());
}

/** Kaspa bech32-variant address encoding (version byte + payload). */
export function encodeKaspaAddress(version: number, payload: Buffer): string {
  const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const prefix = 'kaspa';
  const data: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const byte of [version, ...payload]) {
    buf = (buf << 8) | byte;
    for (bits += 8; bits >= 5; bits -= 5) data.push((buf >> (bits - 5)) & 31);
    buf &= (1 << bits) - 1;
  }
  if (bits > 0) data.push((buf << (5 - bits)) & 31);

  // Kaspa checksum: bech32 polymod with Kaspa's generator constants,
  // prefix folded in as 5-bit groups.
  const gen = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
  let c = 1n;
  const fold = (v: number) => {
    const top = c >> 35n;
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(v);
    gen.forEach((g, i) => { if ((top >> BigInt(i)) & 1n) c ^= g; });
  };
  for (const ch of prefix) fold(ch.charCodeAt(0) & 31);
  fold(0);
  for (const v of data) fold(v);
  for (let i = 0; i < 8; i++) fold(0);
  const sum = c ^ 1n;
  const check: number[] = [];
  for (let i = 0; i < 8; i++) check.push(Number((sum >> BigInt(35 - 5 * i)) & 31n));
  return `${prefix}:${[...data, ...check].map((v) => charset[v]).join('')}`;
}

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** True when x is a valid secp256k1 x coordinate (x^3+7 is a quadratic residue). */
export function isCurvePointX(payload: Buffer): boolean {
  const x = BigInt('0x' + payload.toString('hex'));
  if (x === 0n || x >= SECP256K1_P) return false;
  const y2 = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
  return modPow(y2, (SECP256K1_P - 1n) / 2n, SECP256K1_P) === 1n;
}

/**
 * Decode a subname payee record: one CBOR byte string (head 0x58 0x21),
 * a scheme byte and a 32-byte payload. Schemes: 0x00 schnorr, 0x03 P2SH,
 * 0x85/0x86 ECDSA (low bit is y parity). Covenant scheme 0x04 is never paid.
 * Returns null on any fault (fail closed).
 */
export function decodeSubnamePayee(record: unknown): string | null {
  const hex = record && typeof record === 'object' ? (record as any).opaque : null;
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{70}$/.test(hex)) return null;
  const bytes = Buffer.from(hex, 'hex');
  if (bytes[0] !== 0x58 || bytes[1] !== 0x21) return null;
  const scheme = bytes[2];
  const payload = bytes.subarray(3);
  if (payload.length !== 32 || payload.every((b) => b === 0)) return null;
  if (scheme === 0x00) {
    if (!isCurvePointX(payload)) return null;
    return encodeKaspaAddress(0, payload);
  }
  if (scheme === 0x03) return encodeKaspaAddress(8, payload);
  if (scheme === 0x85 || scheme === 0x86) {
    if (!isCurvePointX(payload)) return null;
    const compressed = Buffer.concat([Buffer.from([scheme === 0x85 ? 0x03 : 0x02]), payload]);
    return encodeKaspaAddress(1, compressed);
  }
  return null;
}

export interface DotkResolution {
  display: string;
  address: string;
  /** Parent owner address for subnames (shown apart from the payee). */
  parentAddress?: string;
  isSubname: boolean;
}

/**
 * Resolve alice.k / bob.alice.k to a payee address, or null (fail closed on
 * 404, covenant owner, registry mismatch, malformed or mismatched answers).
 */
export async function resolveDotkName(
  input: string,
  httpGet: DotkHttpGet = defaultHttpGet
): Promise<DotkResolution | null> {
  const parsed = parseDotkName(input);
  if (!parsed) return null;
  try {
    const { status, data } = await httpGet(`${DOTK_API_BASE}/names/${encodeURIComponent(parsed.parent)}`);
    if (status !== 200 || !data || typeof data !== 'object') return null;
    if (data.registryCovenantId !== DOTK_REGISTRY_COVENANT_ID) return null;
    if (String(data.name || '').toLowerCase() !== parsed.parent) return null;
    if (data.ownerType === 4) return null; // covenant owner: no address to pay
    if (!isValidKaspaAddress(data.address)) return null;
    const parentAddress = data.address.trim().toLowerCase();

    if (!parsed.label) {
      return { display: parsed.display, address: parentAddress, isSubname: false };
    }
    const card = data.card;
    if (!card || card.live !== true || !card.records || typeof card.records !== 'object') return null;
    const payee = decodeSubnamePayee(card.records[`sub:${parsed.label}`]);
    if (!payee || !isValidKaspaAddress(payee)) return null;
    return { display: parsed.display, address: payee, parentAddress, isSubname: true };
  } catch {
    return null;
  }
}

/** Reverse lookup: .k names behind an address, primary first. [] on any fault. */
export async function dotkNamesForAddress(
  address: string,
  httpGet: DotkHttpGet = defaultHttpGet
): Promise<string[]> {
  if (!isValidKaspaAddress(address)) return [];
  try {
    const { status, data } = await httpGet(
      `${DOTK_API_BASE}/addresses/${encodeURIComponent(address.trim().toLowerCase())}`
    );
    if (status !== 200 || !data || data.registryCovenantId !== DOTK_REGISTRY_COVENANT_ID) return [];
    if (String(data.address || '').toLowerCase() !== address.trim().toLowerCase()) return [];
    const names: string[] = Array.isArray(data.names)
      ? data.names.filter((n: any) => typeof n === 'string' && NAME_RE.test(n.toLowerCase()))
      : [];
    const primary = (Array.isArray(data.cards) ? data.cards : [])
      .find((c: any) => c?.records?.primary === true && names.includes(c.name))?.name;
    const sorted = [...names].sort((a, b) => a.length - b.length || a.localeCompare(b));
    const ordered = primary ? [primary, ...sorted.filter((n) => n !== primary)] : sorted;
    return ordered.map((n) => `${n.toLowerCase()}.k`);
  } catch {
    return [];
  }
}
