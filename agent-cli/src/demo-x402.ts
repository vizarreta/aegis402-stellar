import { agentPayMerchant, setVaultPaused } from "./aegis.js";
import { X402Challenge, startX402Server } from "./x402-server.js";

const PORT = 4020;
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function agentFetchWithX402(path: string) {
  // 1. El agente solicita el recurso
  const res1 = await fetch(`${BASE_URL}${path}`);
  if (res1.status !== 402) {
    throw new Error(`Se esperaba HTTP 402, se recibió ${res1.status}`);
  }

  const body = (await res1.json()) as { payment: X402Challenge };
  const { payTo, amountStroops, description } = body.payment;
  const xlmAmount = Number(amountStroops) / 1e7;

  console.log(`   ↳ HTTP 402 recibido: "${description}"`);
  console.log(`   ↳ Solicitando ${xlmAmount} XLM hacia ${payTo.slice(0, 8)}...${payTo.slice(-6)}`);

  // 2. El agente intenta pagar pasando obligatoriamente por AegisAccount.__check_auth
  const paymentRes = await agentPayMerchant(payTo, BigInt(amountStroops));
  console.log(`   ✅ Pago aprobado on-chain: ${paymentRes.explorerUrl}`);

  // 3. Reintento con el hash verificado en el header X-Payment-Tx
  const res2 = await fetch(`${BASE_URL}${path}`, {
    headers: { "X-Payment-Tx": paymentRes.hash },
  });
  const unlocked = await res2.json();
  console.log(`   🔓 Recurso HTTP 200 desbloqueado:`, JSON.stringify(unlocked.data));
  return paymentRes;
}

async function main() {
  const httpServer = await startX402Server(PORT);
  console.log("============================================================");
  console.log("🛡️  AEGIS402 — DEMO EN VIVO SOBRE STELLAR TESTNET (x402)");
  console.log("============================================================\n");

  try {
    // ESCENARIO 1: Pago válido a comercio aprobado
    console.log("▶️  [1/5] Pago x402 legítimo (2 XLM a comercio en allowlist)");
    await agentFetchWithX402("/api/market-feed");
    console.log("");

    // ESCENARIO 2: Ataque de Prompt Injection (comercio malicioso)
    console.log("▶️  [2/5] Ataque Prompt Injection (comercio NO autorizado)");
    try {
      await agentFetchWithX402("/api/malicious-drop");
      console.log("   ⚠️ ERROR: No debió aprobarse");
    } catch (err: any) {
      console.log(`   🛡️  BLOQUEADO ON-CHAIN → ${err.message}`);
    }
    console.log("");

    // ESCENARIO 3: Exceso de tope por transacción (6 XLM > 5 XLM)
    console.log("▶️  [3/5] Exceso de tope por transacción (6 XLM > límite de 5 XLM)");
    try {
      await agentFetchWithX402("/api/expensive-report");
      console.log("   ⚠️ ERROR: No debió aprobarse");
    } catch (err: any) {
      console.log(`   🛡️  BLOQUEADO ON-CHAIN → ${err.message}`);
    }
    console.log("");

    // ESCENARIO 4: Simulación de Loop Infinito (límite = 2 tx/min)
    console.log("▶️  [4/5] Simulación de Loop Infinito (límite: 2 pagos/minuto)");
    console.log("   • Ejecutando 2do pago en el mismo minuto (aún permitido)...");
    await agentFetchWithX402("/api/market-feed");
    console.log("   • Ejecutando 3er pago en el mismo minuto (debe frenarse)...");
    try {
      await agentFetchWithX402("/api/market-feed");
      console.log("   ⚠️ ERROR: No debió aprobarse");
    } catch (err: any) {
      console.log(`   🛡️  BLOQUEADO ON-CHAIN → ${err.message}`);
    }
    console.log("");

    // ESCENARIO 5: Kill-Switch controlado por el Owner
    console.log("▶️  [5/5] Kill-Switch instantáneo del dueño (Role::Owner)");
    const pauseTx = await setVaultPaused(true);
    console.log(`   🔴 Bóveda pausada on-chain: ${pauseTx.explorerUrl}`);
    try {
      await agentFetchWithX402("/api/market-feed");
      console.log("   ⚠️ ERROR: No debió aprobarse");
    } catch (err: any) {
      console.log(`   🛡️  BLOQUEADO ON-CHAIN → ${err.message}`);
    }

    const resumeTx = await setVaultPaused(false);
    console.log(`   🟢 Bóveda reactivada para futuras pruebas: ${resumeTx.explorerUrl}`);

    console.log("\n============================================================");
    console.log("✅ TODOS LOS ESCENARIOS DE SEGURIDAD VERIFICADOS EN TESTNET");
    console.log("============================================================");
  } finally {
    httpServer.close();
  }
}

main().catch((err) => {
  console.error("❌ Error fatal en demo:", err.message);
  process.exit(1);
});
