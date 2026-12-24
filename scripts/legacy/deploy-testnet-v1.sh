#!/usr/bin/env bash
# DEPRECATED: v1 single-agent deploy script. Use scripts/deploy-testnet-v2.sh for AegisAccount v2.
set -euo pipefail

# Helper: convierte una clave pÃºblica Stellar (G...) a 32 bytes hex (sin dependencias)
g_to_hex() {
  node -e '
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const s = process.argv[1];
    let bits = 0, val = 0, out = [];
    for (const c of s) {
      val = (val << 5) | alphabet.indexOf(c);
      bits += 5;
      if (bits >= 8) { out.push((val >> (bits - 8)) & 0xff); bits -= 8; }
    }
    console.log(Buffer.from(out.slice(1, 33)).toString("hex"));
  ' "$1"
}

OWNER_G=$(stellar keys address aegis-owner)
AGENT_G=$(stellar keys address aegis-agent)
MERCHANT_OK_G=$(stellar keys address merchant-ok)
MERCHANT_BAD_G=$(stellar keys address merchant-bad)

OWNER_HEX=$(g_to_hex "$OWNER_G")
AGENT_HEX=$(g_to_hex "$AGENT_G")

WASM_PATH="target/wasm32v1-none/release/aegis_account.wasm"
if [ ! -f "$WASM_PATH" ]; then
  WASM_PATH="target/wasm32-unknown-unknown/release/aegis_account.wasm"
fi

echo "==> Desplegando AegisAccount en Testnet..."
# PolÃ­tica inicial (7 decimales):
# - max_per_tx: 5 XLM (50_000_000)
# - daily_limit: 12 XLM (120_000_000)
# - max_tx_per_minute: 2 pagos/min
CONTRACT_ID=$(stellar contract deploy \
  --wasm "$WASM_PATH" \
  --source-account aegis-owner \
  --network testnet \
  -- \
  --owner "$OWNER_HEX" \
  --agent "$AGENT_HEX" \
  --max_per_tx 50000000 \
  --daily_limit 120000000 \
  --max_tx_per_minute 2)

XLM_SAC=$(stellar contract id asset --asset native --network testnet)

echo "==> Fondeando la bÃ³veda con 50 XLM (SAC nativo)..."
stellar contract invoke \
  --id "$XLM_SAC" \
  --source-account aegis-owner \
  --network testnet \
  -- \
  transfer \
  --from "$OWNER_G" \
  --to "$CONTRACT_ID" \
  --amount 500000000

echo ""
echo "=========================================="
echo "DESPLIEGUE EXITOSO EN STELLAR TESTNET"
echo "=========================================="
echo "AEGIS_CONTRACT_ID=$CONTRACT_ID"
echo "XLM_SAC_ID=$XLM_SAC"
echo "OWNER_G=$OWNER_G"
echo "AGENT_G=$AGENT_G"
echo "MERCHANT_OK_G=$MERCHANT_OK_G"
echo "MERCHANT_BAD_G=$MERCHANT_BAD_G"
echo "=========================================="
