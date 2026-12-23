import {
  MERCHANT_OK_G,
  allowMerchant,
  tradingKeypair,
  upsertAgent,
} from "./aegis.js";

async function main() {
  console.log(`==> [1/2] Autorizando comercio en allowlist: ${MERCHANT_OK_G}`);
  const mTx = await allowMerchant(MERCHANT_OK_G, true);
  console.log(`✅ Comercio aprobado on-chain: ${mTx.explorerUrl}`);

  if (!tradingKeypair) {
    console.log("⚠️  TRADING_AGENT_SECRET no está definido en .env; omitiendo registro del 2.º agente.");
    return;
  }

  const expires30d = BigInt(Math.floor(Date.now() / 1000) + 30 * 86400);
  console.log(`==> [2/2] Registrando 2.º agente ("trading"): ${tradingKeypair.publicKey()}`);
  const aTx = await upsertAgent({
    agentPubKeyBytes: new Uint8Array(tradingKeypair.rawPublicKey()),
    label: "trading",
    maxPerTxStroops: 100_000_000n,  // 10 XLM/tx
    dailyLimitStroops: 300_000_000n, // 30 XLM/día
    maxTxPerMinute: 5,
    expiresAtUnix: expires30d,
    active: true,
  });
  console.log(`✅ Agente "trading" registrado on-chain: ${aTx.explorerUrl}`);
}

main().catch((err) => {
  console.error("❌ Error en setup-v2:", err.message);
  process.exit(1);
});
