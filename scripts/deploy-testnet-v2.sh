#!/usr/bin/env bash
set -euo pipefail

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
RESEARCH_G=$(stellar keys address aegis-agent)
TRADING_G=$(stellar keys address aegis-trading)
MERCHANT_OK_G=$(stellar keys address merchant-ok)
MERCHANT_BAD_G=$(stellar keys address merchant-bad)

OWNER_HEX=$(g_to_hex "$OWNER_G")
RESEARCH_HEX=$(g_to_hex "$RESEARCH_G")
XLM_SAC=$(stellar contract id asset --asset native --network testnet)

# Expiración de la sesión inicial: 30 días desde ahora (Unix timestamp)
EXPIRES_AT=$(node -e 'console.log(Math.floor(Date.now() / 1000) + 30 * 86400)')

WASM_PATH="target/wasm32v1-none/release/aegis_account.wasm"

echo "==> Desplegando AegisAccount v2 (Multi-Agente) en Testnet..."
CONTRACT_ID=$(stellar contract deploy \
  --wasm "$WASM_PATH" \
  --source-account aegis-owner \
  --network testnet \
  -- \
  --owner "$OWNER_HEX" \
  --default_token "$XLM_SAC" \
  --initial_agent "$RESEARCH_HEX" \
  --initial_label "research" \
  --max_per_tx 50000000 \
  --daily_limit 120000000 \
  --max_tx_per_minute 2 \
  --expires_at "$EXPIRES_AT")

echo "==> Fondeando la bóveda v2 con 50 XLM (SAC nativo)..."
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
echo "AEGISACCOUNT V2 DESPLEGADO EN TESTNET"
echo "=========================================="
echo "AEGIS_CONTRACT_ID=$CONTRACT_ID"
echo "XLM_SAC_ID=$XLM_SAC"
echo "OWNER_G=$OWNER_G"
echo "RESEARCH_AGENT_G=$RESEARCH_G"
echo "TRADING_AGENT_G=$TRADING_G"
echo "MERCHANT_OK_G=$MERCHANT_OK_G"
echo "MERCHANT_BAD_G=$MERCHANT_BAD_G"
echo "INITIAL_EXPIRES_AT=$EXPIRES_AT"
echo "=========================================="
