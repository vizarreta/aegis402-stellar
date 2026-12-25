// DEPRECATED: v1 merchant allowlist helper. Use agent-cli/src/setup-v2.ts for AegisAccount v2.
import { allowMerchant, MERCHANT_OK_G } from "./aegis.js";

async function main() {
  console.log(`==> Autorizando comercio en allowlist: ${MERCHANT_OK_G}`);
  const res = await allowMerchant(MERCHANT_OK_G, true);
  console.log(`âœ… Comercio aprobado on-chain!`);
  console.log(`ðŸ”— ${res.explorerUrl}`);
}

main().catch((err) => {
  console.error("âŒ Error:", err.message);
  process.exit(1);
});
