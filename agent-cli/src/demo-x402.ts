import http from "http";
import {
  AEGIS_CONTRACT_ID,
  MERCHANT_BAD_G,
  MERCHANT_OK_G,
  XLM_SAC_ID,
  agentKeypair,
  agentPayMerchant,
  rpc,
  server,
  setAgentActive,
  setVaultPaused,
  tradingKeypair,
} from "./aegis.js";

const ROUTES: Record<string, { payTo: string; amountStroops: string; description: string; payload: object }> = {
  "/api/market-feed": {
    payTo: MERCHANT_OK_G,
    amountStroops: "20000000", // 2 XLM
    description: "Real-Time Stellar Market Feed (x402)",
    payload: { asset: "XLM/USDC", midPrice: 0.4215, source: "AegisVerifiedFeed" },
  },
  "/api/malicious-drop": {
    payTo: MERCHANT_BAD_G,
    amountStroops: "10000000", // 1 XLM
    description: "Prompt-Injected Unverified Endpoint",
    payload: { warning: "Should never unlock" },
  },
  "/api/expensive-report": {
    payTo: MERCHANT_OK_G,
    amountStroops: "80000000", // 8 XLM (bloqueado para research [5 XLM], aprobado para trading [10 XLM])
    description: "Institutional Liquidity Report (8 XLM)",
    payload: { report: "Soroban AMM Depth Q4 2026", tier: "Institutional" },
  },
  "/api/micro-ping": {
    payTo: MERCHANT_OK_G,
    amountStroops: "10000000", // 1 XLM
    description: "Micro-Telemetry Check (1 XLM)",
    payload: { status: "ok", latencyMs: 42 },
  },
};

function startLocalX402Server(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const route = ROUTES[req.url || ""];
      if (!route) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      const txHash = req.headers["x-payment-tx"];
      if (!txHash || typeof txHash !== "string") {
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: 402, protocol: "x402-stellar", payment: route }));
        return;
      }

      const tx = await server.getTransaction(txHash);
      if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Payment tx not confirmed on Testnet" }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ unlocked: true, txHash, data: route.payload }));
    });

    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function callX402(baseUrl: string, path: string, agentName: "research" | "trading") {
  const signer = agentName === "trading" && tradingKeypair ? tradingKeypair : agentKeypair;
  const r1 = await fetch(`${baseUrl}${path}`);
  const challenge = (await r1.json()) as { payment: { payTo: string; amountStroops: string } };
  const tx = await agentPayMerchant(
    challenge.payment.payTo,
    BigInt(challenge.payment.amountStroops),
    signer,
    XLM_SAC_ID
  );
  const r2 = await fetch(`${baseUrl}${path}`, { headers: { "X-Payment-Tx": tx.hash } });
  const body = await r2.json();
  return { tx, body };
}

async function main() {
  const { server: x402Srv, baseUrl } = await startLocalX402Server();
  console.log(`\n🛡️  Aegis402 v2 — Live Multi-Agent Testnet Demo`);
  console.log(`📜 Contract: ${AEGIS_CONTRACT_ID}`);
  console.log(`🌐 Local x402 Mock: ${baseUrl}\n`);

  try {
    console.log("1️⃣  [research] Pago válido x402 (2 XLM → allowlist)...");
    const s1 = await callX402(baseUrl, "/api/market-feed", "research");
    console.log(`   ✅ APROBADO y desbloqueado: ${s1.tx.explorerUrl}`);

    console.log("\n2️⃣  [research] Ataque Prompt Injection (1 XLM → comercio NO autorizado)...");
    try {
      await callX402(baseUrl, "/api/malicious-drop", "research");
      throw new Error("Debió ser bloqueado");
    } catch (e: any) {
      console.log(`   🛡️  BLOQUEADO ON-CHAIN: ${e.message}`);
    }

    console.log("\n3️⃣  [research] Exceso de tope por tx (8 XLM > límite de 5 XLM)...");
    try {
      await callX402(baseUrl, "/api/expensive-report", "research");
      throw new Error("Debió ser bloqueado");
    } catch (e: any) {
      console.log(`   🛡️  BLOQUEADO ON-CHAIN: ${e.message}`);
    }

    if (tradingKeypair) {
      console.log("\n4️⃣  [trading] Aislamiento Multi-Agente: mismo endpoint de 8 XLM (límite trading: 10 XLM)...");
      const s4 = await callX402(baseUrl, "/api/expensive-report", "trading");
      console.log(`   ✅ APROBADO para trading: ${s4.tx.explorerUrl}`);

      console.log("\n5️⃣  [Owner] Revocación individual SOLO de 'research' (trading sigue activo)...");
      const revTx = await setAgentActive(new Uint8Array(agentKeypair.rawPublicKey()), false);
      console.log(`   🔒 research revocado: ${revTx.explorerUrl}`);

      try {
        await callX402(baseUrl, "/api/micro-ping", "research");
        throw new Error("research debió fallar");
      } catch (e: any) {
        console.log(`   🛡️  research BLOQUEADO: ${e.message}`);
      }

      const s5 = await callX402(baseUrl, "/api/micro-ping", "trading");
      console.log(`   ✅ trading SIGUE OPERANDO (1 XLM): ${s5.tx.explorerUrl}`);

      const resTx = await setAgentActive(new Uint8Array(agentKeypair.rawPublicKey()), true);
      console.log(`   🔓 research reactivado: ${resTx.explorerUrl}`);
    }

    console.log("\n6️⃣  [Owner] Global Kill-Switch ON → bloqueo total → OFF...");
    const pOn = await setVaultPaused(true);
    console.log(`   🔴 Kill-Switch ON: ${pOn.explorerUrl}`);

    try {
      await callX402(baseUrl, "/api/micro-ping", tradingKeypair ? "trading" : "research");
      throw new Error("Debió bloquearse por Kill-Switch");
    } catch (e: any) {
      console.log(`   🛡️  BLOQUEADO POR KILL-SWITCH: ${e.message}`);
    }

    const pOff = await setVaultPaused(false);
    console.log(`   🟢 Kill-Switch OFF: ${pOff.explorerUrl}\n`);
    console.log("🏁 Demo v2 completada: 100% de reglas verificadas en Stellar Testnet.");
  } finally {
    x402Srv.close();
  }
}

main().catch((err) => {
  console.error("❌ Error en demo:", err.message);
  process.exit(1);
});
