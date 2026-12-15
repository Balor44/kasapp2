#!/usr/bin/env bash
# Compile the covenant contracts with silverc.
#
# Constructor args (keys + caps) are baked into the redeem script, so the
# artifact this produces is specific to one vault instance. Recompile and
# re-verify the derived P2SH address whenever any value changes; never fund
# an address derived from placeholder/dummy keys.
#
# Required env:
#   COVENANT_VAULT_HOT_PUBKEY       32-byte x-only pubkey hex (operator hot key)
#   COVENANT_VAULT_COLD_PUBKEY      32-byte x-only pubkey hex (offline cold key)
#   COVENANT_VAULT_GUARDIAN_PUBKEY  32-byte x-only pubkey hex (off-server guardian)
# Optional env (sompi / DAA integers, defaults = pilot proposal in docs/COVENANT-VAULT.md):
#   RELEASE_CAP_SOMPI=20000000000        (200 KAS)
#   LARGE_CAP_SOMPI=100000000000         (1000 KAS)
#   RELEASE_PERIOD_DAA=864000            (~24h at 10 BPS)
#   MAX_FEE_SOMPI=10000000               (0.1 KAS ceiling)
#   MIN_SUCCESSOR_SOMPI=100000000        (1 KAS)
#   SILVERC=/path/to/silverc             (default: silverc on PATH)
set -euo pipefail
cd "$(dirname "$0")/.."

SILVERC="${SILVERC:-silverc}"
command -v "$SILVERC" >/dev/null || { echo "silverc not found. Download: https://github.com/kaspanet/silverscript/releases (v1.0.0 used for this prototype)"; exit 1; }
for v in COVENANT_VAULT_HOT_PUBKEY COVENANT_VAULT_COLD_PUBKEY COVENANT_VAULT_GUARDIAN_PUBKEY; do
  [ -n "${!v:-}" ] || { echo "$v is required (32-byte x-only pubkey hex)"; exit 1; }
done

OUT="${1:-build/covenant}"
mkdir -p "$OUT"
ARGS="$OUT/OperatorVault.args.json"
python3 - "$ARGS" <<'PY'
import json, os, sys
def b(name):
    h = os.environ[name].strip().lower()
    raw = bytes.fromhex(h)
    assert len(raw) == 32, f"{name} must be 32 bytes"
    return {"kind": "bytes", "value": list(raw)}
def i(name, default):
    return {"kind": "int", "value": int(os.environ.get(name, default))}
args = [
    b("COVENANT_VAULT_HOT_PUBKEY"),
    b("COVENANT_VAULT_COLD_PUBKEY"),
    b("COVENANT_VAULT_GUARDIAN_PUBKEY"),
    i("RELEASE_CAP_SOMPI", "20000000000"),
    i("LARGE_CAP_SOMPI", "100000000000"),
    i("RELEASE_PERIOD_DAA", "864000"),
    i("MAX_FEE_SOMPI", "10000000"),
    i("MIN_SUCCESSOR_SOMPI", "100000000"),
]
json.dump(args, open(sys.argv[1], "w"), indent=2)
PY

"$SILVERC" contracts/OperatorVault.sil --constructor-args "$ARGS" -o "$OUT/OperatorVault.json"
echo "Compiled $OUT/OperatorVault.json"
echo "Next: node scripts/covenant-vault-dryrun.js $OUT/OperatorVault.json   (unsigned dry run)"
echo "Verify the derived vault address with a second tool before funding anything."
