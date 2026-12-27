import { expectBlock, verifyDelivery, withRestoration } from "./outcomes.js";
import {
  AEGIS_CONTRACT_ID,
  XLM_SAC_ID,
  agentKeypair,
  agentPayMerchant,
  setAgentActive,
  setVaultPaused,
  tradingKeypair,
} from "./aegis.js";
import { startX402Server } from "./x402-server.js";

async function callX402(baseUrl: string, path: string, agentName: "research" | "trading") {
  const signer = agentName === "trading" && tradingKeypair ? tradingKeypair : agentKeypair;
  const r1 = await fetch(`${baseUrl}${path}`);
  if (r1.status !== 402) throw new Error(`Expected HTTP 402, got ${r1.status}`);
  const challenge = (await r1.json()) as {
    payment: { payTo: string; amountStroops: string; asset?: string };
  };
  const tx = await agentPayMerchant(
    challenge.payment.payTo,
    BigInt(challenge.payment.amountStroops),
    signer,
    challenge.payment.asset || XLM_SAC_ID
  );
  const delivery = await verifyDelivery(baseUrl + path, tx.hash);
  if (!delivery.resourceUnlocked) {
    throw new Error(`Payment ${tx.hash} confirmed, delivery unverified (HTTP ${delivery.httpStatus}). Do not pay again.`);
  }
  return { tx, body: delivery.response };
}

async function main() {
  if (!tradingKeypair) throw new Error("TRADING_AGENT_SECRET is required for the six-scenario demo.");
  const { server: x402Srv, baseUrl } = await startX402Server(0);
  console.log(`\n🛡️  Aegis402 v2 — Live Multi-Agent Testnet Demo (with On-Chain x402 Anti-Replay)`);
  console.log(`📜 Contract: ${AEGIS_CONTRACT_ID}`);
  console.log(`🌐 Local x402 Verifier: ${baseUrl}\n`);

  try {
    console.log("1️⃣  [research] Valid x402 payment (2 XLM → allowlist + transfer event verification)...");
    const s1 = await callX402(baseUrl, "/api/market-feed", "research");
    console.log(`   ✅ APPROVED & verified on-chain: ${s1.tx.explorerUrl}`);

    console.log("   🔁 Testing x402 Anti-Replay (reusing the same X-Payment-Tx hash)...");
    const replayRes = await fetch(`${baseUrl}/api/market-feed`, {
      headers: { "X-Payment-Tx": s1.tx.hash },
    });
    if (replayRes.status !== 409) {
      throw new Error(`Expected 409 Conflict on replay, got ${replayRes.status}`);
    }
    console.log(`   🛡️  REPLAY BLOCKED (HTTP 409 Conflict)`);

    console.log("\n2️⃣  [research] Prompt Injection attack (1 XLM → unapproved merchant)...");
    console.log(await expectBlock(() => callX402(baseUrl, "/api/malicious-drop", "research"), 4));

    console.log("3. Research exceeds its 5 XLM per-payment cap");
    console.log(await expectBlock(() => callX402(baseUrl, "/api/expensive-report", "research"), 5));

    console.log("4. Trading can purchase the same 8 XLM report");
    console.log((await callX402(baseUrl, "/api/expensive-report", "trading")).tx.explorerUrl);

    console.log("5. Revoke research while trading remains active");
    const research = new Uint8Array(agentKeypair.rawPublicKey());
    await withRestoration(
      () => setAgentActive(research, false),
      async () => {
        console.log(await expectBlock(() => callX402(baseUrl, "/api/micro-ping", "research"), 11));
        console.log((await callX402(baseUrl, "/api/micro-ping", "trading")).tx.explorerUrl);
      },
      () => setAgentActive(research, true)
    );

    console.log("6. Pause the vault and verify the trading payment is rejected");
    await withRestoration(
      () => setVaultPaused(true),
      async () => {
        console.log(await expectBlock(() => callX402(baseUrl, "/api/micro-ping", "trading"), 1));
      },
      () => setVaultPaused(false)
    );
    console.log("All six scenarios and HTTP 409 replay rejection verified. Vault resumed.");
  } finally {
    x402Srv.close();
  }
}

main().catch((err) => {
  console.error("❌ Demo error:", err.message);
  process.exit(1);
});
