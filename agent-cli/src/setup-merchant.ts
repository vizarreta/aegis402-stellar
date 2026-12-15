import { allowMerchant, MERCHANT_OK_G } from "./aegis.js";

async function main() {
  console.log(`==> Autorizando comercio en allowlist: ${MERCHANT_OK_G}`);
  const res = await allowMerchant(MERCHANT_OK_G, true);
  console.log(`✅ Comercio aprobado on-chain!`);
  console.log(`🔗 ${res.explorerUrl}`);
}

main().catch((err) => {
  console.error("❌ Error:", err.message);
  process.exit(1);
});
