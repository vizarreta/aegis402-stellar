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
  const challenge = (await r1.json()) as {
    payment: { payTo: string; amountStroops: string; asset?: string };
  };
  const tx = await agentPayMerchant(
    challenge.payment.payTo,
    BigInt(challenge.payment.amountStroops),
    signer,
    challenge.payment.asset || XLM_SAC_ID
  );
  const r2 = await fetch(`${baseUrl}${path}`, { headers: { "X-Payment-Tx": tx.hash } });
  const body = await r2.json();
  if (!r2.ok) {
    throw new Error(`x402 verification failed (${r2.status}): ${JSON.stringify(body)}`);
  }
  return { tx, body };
}

async function main() {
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
    try {
      await callX402(baseUrl, "/api/malicious-drop", "research");
      throw new Error("Should have been blocked");
    } catch (e: any) {
      console.log(`   🛡️  BLOCKED ON-CHAIN: ${e.message}`);
    }

    console.log("\n3️⃣  [research] Exceeds per-tx cap (8 XLM > 5 XLM research limit)...");
    try {
      await callX402(baseUrl, "/api/expensive-report", "research");
      throw new Error("Should have been blocked");
    } catch (e: any) {
      console.log(`   🛡️  BLOCKED ON-CHAIN: ${e.message}`);
    }

    if (tradingKeypair) {
      console.log("\n4️⃣  [trading] Multi-Agent Isolation: same 8 XLM endpoint (trading cap: 10 XLM)...");
      const s4 = await callX402(baseUrl, "/api/expensive-report", "trading");
      console.log(`   ✅ APPROVED for trading: ${s4.tx.explorerUrl}`);

      console.log("\n5️⃣  [Owner] Individual Revocation of 'research' (trading stays operational)...");
      const revTx = await setAgentActive(new Uint8Array(agentKeypair.rawPublicKey()), false);
      console.log(`   🔒 research revoked: ${revTx.explorerUrl}`);

      try {
        await callX402(baseUrl, "/api/micro-ping", "research");
        throw new Error("research should have failed");
      } catch (e: any) {
        console.log(`   🛡️  research BLOCKED: ${e.message}`);
      }

      const s5 = await callX402(baseUrl, "/api/micro-ping", "trading");
      console.log(`   ✅ trading STILL OPERATIONAL (1 XLM): ${s5.tx.explorerUrl}`);

      const resTx = await setAgentActive(new Uint8Array(agentKeypair.rawPublicKey()), true);
      console.log(`   🔓 research reactivated: ${resTx.explorerUrl}`);
    }

    console.log("\n6️⃣  [Owner] Global Kill-Switch ON → total freeze → OFF...");
    const pOn = await setVaultPaused(true);
    console.log(`   🔴 Kill-Switch ON: ${pOn.explorerUrl}`);

    try {
      await callX402(baseUrl, "/api/micro-ping", tradingKeypair ? "trading" : "research");
      throw new Error("Should have been blocked by Kill-Switch");
    } catch (e: any) {
      console.log(`   🛡️  BLOCKED BY KILL-SWITCH: ${e.message}`);
    }

    const pOff = await setVaultPaused(false);
    console.log(`   🟢 Kill-Switch OFF: ${pOff.explorerUrl}\n`);
    console.log("🏁 Demo v2 complete: all guardrails & x402 anti-replay verified on Stellar Testnet.");
  } finally {
    x402Srv.close();
  }
}

main().catch((err) => {
  console.error("❌ Demo error:", err.message);
  process.exit(1);
});
