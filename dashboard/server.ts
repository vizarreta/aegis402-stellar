import http from "http";
import fs from "fs";
import path from "path";
import {
  Address,
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
  AEGIS_CONTRACT_ID,
  MERCHANT_BAD_G,
  MERCHANT_OK_G,
  XLM_SAC_ID,
  agentPayMerchant,
  ownerKeypair,
  server,
  setVaultPaused,
} from "../agent-cli/src/aegis.js";

interface ActivityEntry {
  id: string;
  timestamp: string;
  type: "APPROVED" | "BLOCKED" | "ADMIN";
  scenario: string;
  amountXlm?: number;
  merchant?: string;
  detail: string;
  txHash?: string;
}

const activityLog: ActivityEntry[] = [];

async function simulateRead(contractId: string, method: string, args: any[] = []) {
  const account = await server.getAccount(ownerKeypair.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) {
    throw new Error(rpc.Api.isSimulationError(sim) ? sim.error : "Read simulation empty");
  }
  return scValToNative(sim.result.retval);
}

async function getOnChainOverview() {
  const [status, rawBalance, latest] = await Promise.all([
    simulateRead(AEGIS_CONTRACT_ID, "get_status"),
    simulateRead(XLM_SAC_ID, "balance", [new Address(AEGIS_CONTRACT_ID).toScVal()]),
    server.getLatestLedger(),
  ]);

  // Indexar eventos recientes de transferencias del token XLM SAC envolvendo la bóveda
  const indexedTransfers: Array<{
    ledger: number;
    txHash: string;
    from: string;
    to: string;
    amountXlm: number;
  }> = [];

  try {
    const startLedger = Math.max(1, latest.sequence - 4000);
    const evRes = await server.getEvents({
      startLedger,
      filters: [{ type: "contract", contractIds: [XLM_SAC_ID] }],
      limit: 50,
    });

    for (const ev of evRes.events ?? []) {
      const topics = (ev.topic ?? []).map((t: any) => {
        try {
          return scValToNative(t);
        } catch {
          return null;
        }
      });
      if (topics[0] === "transfer" && (topics[1] === AEGIS_CONTRACT_ID || topics[2] === AEGIS_CONTRACT_ID)) {
        let amt = 0;
        try {
          const val = scValToNative(ev.value);
          amt = Number(typeof val === "object" && val?.amount ? val.amount : val) / 1e7;
        } catch {}
        indexedTransfers.push({
          ledger: ev.ledger,
          txHash: ev.txHash,
          from: String(topics[1]),
          to: String(topics[2]),
          amountXlm: amt,
        });
      }
    }
  } catch {
    // Si RPC recorta el rango de ledgers, devolvemos lo ya indexado
  }

  return {
    contractId: AEGIS_CONTRACT_ID,
    xlmSacId: XLM_SAC_ID,
    merchantOk: MERCHANT_OK_G,
    merchantBad: MERCHANT_BAD_G,
    balanceXlm: Number(rawBalance) / 1e7,
    paused: Boolean(status.paused),
    policy: {
      maxPerTxXlm: Number(status.policy.max_per_tx) / 1e7,
      dailyLimitXlm: Number(status.policy.daily_limit) / 1e7,
      maxTxPerMinute: Number(status.policy.max_tx_per_minute),
    },
    state: {
      spentTodayXlm: Number(status.state.spent_today) / 1e7,
      txThisMinute: Number(status.state.tx_this_minute),
      dayStart: Number(status.state.day_start),
      minuteStart: Number(status.state.minute_start),
    },
    indexedTransfers: indexedTransfers.reverse(),
    activityLog,
  };
}

function sendJson(res: http.ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

const PORT = Number(process.env.DASHBOARD_PORT || 3000);

const httpServer = http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];

  if (req.method === "GET" && url === "/") {
    const html = fs.readFileSync(path.resolve("dashboard/public/index.html"), "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  if (req.method === "GET" && url === "/api/overview") {
    try {
      const overview = await getOnChainOverview();
      sendJson(res, 200, overview);
    } catch (err: any) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.startsWith("/api/action/")) {
    const action = url.replace("/api/action/", "");
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = new Date().toISOString();

    try {
      if (action === "pay-valid") {
        const tx = await agentPayMerchant(MERCHANT_OK_G, 20_000_000n);
        const entry: ActivityEntry = {
          id,
          timestamp,
          type: "APPROVED",
          scenario: "Valid x402 API Payment",
          amountXlm: 2,
          merchant: MERCHANT_OK_G,
          detail: "HTTP 402 settled via AegisAccount.__check_auth",
          txHash: tx.hash,
        };
        activityLog.unshift(entry);
        sendJson(res, 200, entry);
        return;
      }

      if (action === "attack-injection") {
        try {
          const tx = await agentPayMerchant(MERCHANT_BAD_G, 10_000_000n);
          sendJson(res, 200, { unexpected: tx });
        } catch (err: any) {
          const entry: ActivityEntry = {
            id,
            timestamp,
            type: "BLOCKED",
            scenario: "Prompt Injection Attack (Unapproved Merchant)",
            amountXlm: 1,
            merchant: MERCHANT_BAD_G,
            detail: err.message,
          };
          activityLog.unshift(entry);
          sendJson(res, 200, entry);
        }
        return;
      }

      if (action === "attack-overlimit") {
        try {
          const tx = await agentPayMerchant(MERCHANT_OK_G, 60_000_000n);
          sendJson(res, 200, { unexpected: tx });
        } catch (err: any) {
          const entry: ActivityEntry = {
            id,
            timestamp,
            type: "BLOCKED",
            scenario: "Over-Budget Tx (6 XLM > 5 XLM Cap)",
            amountXlm: 6,
            merchant: MERCHANT_OK_G,
            detail: err.message,
          };
          activityLog.unshift(entry);
          sendJson(res, 200, entry);
        }
        return;
      }

      if (action === "toggle-pause") {
        const status = await simulateRead(AEGIS_CONTRACT_ID, "get_status");
        const nextPaused = !Boolean(status.paused);
        const tx = await setVaultPaused(nextPaused);
        const entry: ActivityEntry = {
          id,
          timestamp,
          type: "ADMIN",
          scenario: nextPaused ? "Kill-Switch ACTIVATED (Vault Frozen)" : "Kill-Switch RELEASED (Vault Active)",
          detail: nextPaused ? "Owner froze agent session key on-chain" : "Owner resumed agent payments on-chain",
          txHash: tx.hash,
        };
        activityLog.unshift(entry);
        sendJson(res, 200, entry);
        return;
      }

      sendJson(res, 404, { error: "Unknown action" });
    } catch (err: any) {
      const entry: ActivityEntry = {
        id,
        timestamp,
        type: "BLOCKED",
        scenario: action,
        detail: err.message,
      };
      activityLog.unshift(entry);
      sendJson(res, 200, entry);
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

httpServer.listen(PORT, () => {
  console.log(`\n🛡️  Aegis402 Dashboard & Live Indexer running at http://localhost:${PORT}`);
  console.log(`📡 Watching Soroban Contract: ${AEGIS_CONTRACT_ID} (Stellar Testnet)\n`);
});
