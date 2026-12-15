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
  xdr,
  AEGIS_CONTRACT_ID,
  MERCHANT_BAD_G,
  MERCHANT_OK_G,
  XLM_SAC_ID,
  agentPayMerchant,
  allowMerchant,
  ownerKeypair,
  server,
  setVaultPaused,
  updatePolicy,
} from "../agent-cli/src/aegis.js";

interface TraceStep {
  step: string;
  status: "ok" | "blocked" | "info";
  detail: string;
}

interface ActivityEntry {
  id: string;
  timestamp: string;
  type: "APPROVED" | "BLOCKED" | "ADMIN";
  scenario: string;
  amountXlm?: number;
  merchant?: string;
  detail: string;
  txHash?: string;
  trace?: TraceStep[];
}

const LOG_FILE = path.resolve("dashboard/telemetry.json");

function loadLogs(): ActivityEntry[] {
  try {
    if (fs.existsSync(LOG_FILE)) {
      return JSON.parse(fs.readFileSync(LOG_FILE, "utf8"));
    }
  } catch {}
  return [];
}

function saveLogs(logs: ActivityEntry[]) {
  try {
    fs.writeFileSync(LOG_FILE, JSON.stringify(logs.slice(0, 50), null, 2));
  } catch {}
}

const activityLog: ActivityEntry[] = loadLogs();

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

async function fetchIndexedTransfers(latestLedger: number) {
  const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const vaultTopic = new Address(AEGIS_CONTRACT_ID).toScVal().toXDR("base64");

  const ranges = [15000, 5000, 1500];
  for (const span of ranges) {
    try {
      const startLedger = Math.max(1, latestLedger - span);
      const evRes = await server.getEvents({
        startLedger,
        filters: [
          {
            type: "contract",
            contractIds: [XLM_SAC_ID],
            topics: [
              [transferTopic, vaultTopic, "**"],
              [transferTopic, "*", vaultTopic, "**"],
            ],
          },
        ],
        limit: 50,
      });

      const items: Array<{
        ledger: number;
        txHash: string;
        from: string;
        to: string;
        direction: "OUT" | "IN";
        amountXlm: number;
        createdAt: string;
      }> = [];

      for (const ev of evRes.events ?? []) {
        const topics = (ev.topic ?? []).map((t: any) => {
          try {
            return scValToNative(t);
          } catch {
            return "";
          }
        });
        let amt = 0;
        try {
          const val = scValToNative(ev.value);
          amt = Number(typeof val === "object" && val?.amount ? val.amount : val) / 1e7;
        } catch {}

        const from = String(topics[1] || "");
        const to = String(topics[2] || "");
        items.push({
          ledger: ev.ledger,
          txHash: ev.txHash,
          from,
          to,
          direction: from === AEGIS_CONTRACT_ID ? "OUT" : "IN",
          amountXlm: amt,
          createdAt: ev.ledgerClosedAt || "",
        });
      }
      return items.reverse();
    } catch {
      continue;
    }
  }
  return [];
}

async function getOnChainOverview() {
  const [status, rawBalance, okAllowed, badAllowed, latest] = await Promise.all([
    simulateRead(AEGIS_CONTRACT_ID, "get_status"),
    simulateRead(XLM_SAC_ID, "balance", [new Address(AEGIS_CONTRACT_ID).toScVal()]),
    simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(MERCHANT_OK_G).toScVal()]),
    simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(MERCHANT_BAD_G).toScVal()]),
    server.getLatestLedger(),
  ]);

  const indexedTransfers = await fetchIndexedTransfers(latest.sequence);

  const blockedCount = activityLog.filter((a) => a.type === "BLOCKED").length;
  const approvedCount = indexedTransfers.filter((t) => t.direction === "OUT").length;

  return {
    contractId: AEGIS_CONTRACT_ID,
    xlmSacId: XLM_SAC_ID,
    latestLedger: latest.sequence,
    merchants: [
      { label: "Approved AI Market Feed", address: MERCHANT_OK_G, allowed: Boolean(okAllowed) },
      { label: "Unverified External Tool (Trap)", address: MERCHANT_BAD_G, allowed: Boolean(badAllowed) },
    ],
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
    metrics: {
      approvedPayments: approvedCount,
      blockedThreats: blockedCount,
      totalIndexed: indexedTransfers.length,
    },
    indexedTransfers,
    activityLog,
  };
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res: http.ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function recordEntry(entry: ActivityEntry) {
  activityLog.unshift(entry);
  saveLogs(activityLog);
}

const PORT = Number(process.env.PORT || process.env.DASHBOARD_PORT || 3000);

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
      sendJson(res, 200, await getOnChainOverview());
    } catch (err: any) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/policy") {
    try {
      const body = await readBody(req);
      const maxPerTx = BigInt(Math.round(Number(body.maxPerTxXlm) * 1e7));
      const dailyLimit = BigInt(Math.round(Number(body.dailyLimitXlm) * 1e7));
      const maxPerMin = Number(body.maxTxPerMinute);

      const tx = await updatePolicy(maxPerTx, dailyLimit, maxPerMin);
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        scenario: "On-Chain Policy Updated",
        detail: `New policy: ${body.maxPerTxXlm} XLM/tx · ${body.dailyLimitXlm} XLM/day · ${maxPerMin} tx/min`,
        txHash: tx.hash,
      };
      recordEntry(entry);
      sendJson(res, 200, entry);
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/merchant") {
    try {
      const body = await readBody(req);
      const tx = await allowMerchant(String(body.address), Boolean(body.allowed));
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        scenario: body.allowed ? "Merchant Added to Allowlist" : "Merchant Revoked from Allowlist",
        merchant: String(body.address),
        detail: `Allowlist updated via Role::Owner __check_auth`,
        txHash: tx.hash,
      };
      recordEntry(entry);
      sendJson(res, 200, entry);
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url.startsWith("/api/action/")) {
    const action = url.replace("/api/action/", "");
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = new Date().toISOString();

    try {
      if (action === "pay-valid") {
        const trace: TraceStep[] = [
          { step: "1. AI Agent Request", status: "info", detail: "GET /api/market-feed (Autonomous research task)" },
          { step: "2. HTTP 402 Challenge", status: "info", detail: `x402 invoice: 2.00 XLM → ${MERCHANT_OK_G.slice(0, 8)}...` },
          { step: "3. Session Key Sign", status: "info", detail: "Signed HashIdPreimage with Role::Agent Ed25519 key" },
        ];
        try {
          const tx = await agentPayMerchant(MERCHANT_OK_G, 20_000_000n);
          trace.push({ step: "4. Soroban __check_auth", status: "ok", detail: "All 5 guardrails passed — Settled on Testnet" });
          const entry: ActivityEntry = {
            id, timestamp, type: "APPROVED", scenario: "Valid x402 API Payment",
            amountXlm: 2, merchant: MERCHANT_OK_G,
            detail: "HTTP 402 settled & data unlocked", txHash: tx.hash, trace,
          };
          recordEntry(entry);
          sendJson(res, 200, entry);
        } catch (err: any) {
          trace.push({ step: "4. Soroban __check_auth", status: "blocked", detail: err.message });
          const entry: ActivityEntry = {
            id, timestamp, type: "BLOCKED", scenario: "x402 Payment Rejected by Firewall",
            amountXlm: 2, merchant: MERCHANT_OK_G, detail: err.message, trace,
          };
          recordEntry(entry);
          sendJson(res, 200, entry);
        }
        return;
      }

      if (action === "attack-injection") {
        const trace: TraceStep[] = [
          { step: "1. Prompt Injection", status: "info", detail: "Hidden instruction in webpage forces agent to call /api/malicious-drop" },
          { step: "2. HTTP 402 Challenge", status: "info", detail: `x402 invoice: 1.00 XLM → ${MERCHANT_BAD_G.slice(0, 8)}... (Unverified)` },
          { step: "3. Session Key Sign", status: "info", detail: "Compromised agent signs transfer attempt" },
        ];
        try {
          const tx = await agentPayMerchant(MERCHANT_BAD_G, 10_000_000n);
          sendJson(res, 200, { unexpected: tx });
        } catch (err: any) {
          trace.push({ step: "4. Soroban __check_auth", status: "blocked", detail: err.message });
          const entry: ActivityEntry = {
            id, timestamp, type: "BLOCKED", scenario: "Prompt Injection Blocked",
            amountXlm: 1, merchant: MERCHANT_BAD_G, detail: err.message, trace,
          };
          recordEntry(entry);
          sendJson(res, 200, entry);
        }
        return;
      }

      if (action === "attack-overlimit") {
        const trace: TraceStep[] = [
          { step: "1. Runaway Tool Call", status: "info", detail: "Agent requests expensive /api/expensive-report" },
          { step: "2. HTTP 402 Challenge", status: "info", detail: `x402 invoice: 6.00 XLM → ${MERCHANT_OK_G.slice(0, 8)}... (Exceeds cap)` },
          { step: "3. Session Key Sign", status: "info", detail: "Agent attempts to authorize 6.00 XLM transfer" },
        ];
        try {
          const tx = await agentPayMerchant(MERCHANT_OK_G, 60_000_000n);
          sendJson(res, 200, { unexpected: tx });
        } catch (err: any) {
          trace.push({ step: "4. Soroban __check_auth", status: "blocked", detail: err.message });
          const entry: ActivityEntry = {
            id, timestamp, type: "BLOCKED", scenario: "Per-Tx Cap Violation Blocked",
            amountXlm: 6, merchant: MERCHANT_OK_G, detail: err.message, trace,
          };
          recordEntry(entry);
          sendJson(res, 200, entry);
        }
        return;
      }

      if (action === "toggle-pause") {
        const status = await simulateRead(AEGIS_CONTRACT_ID, "get_status");
        const nextPaused = !Boolean(status.paused);
        const tx = await setVaultPaused(nextPaused);
        const entry: ActivityEntry = {
          id, timestamp, type: "ADMIN",
          scenario: nextPaused ? "Kill-Switch ACTIVATED" : "Kill-Switch RELEASED",
          detail: nextPaused ? "Agent session key frozen on-chain by Owner" : "Agent session key resumed by Owner",
          txHash: tx.hash,
        };
        recordEntry(entry);
        sendJson(res, 200, entry);
        return;
      }

      sendJson(res, 404, { error: "Unknown action" });
    } catch (err: any) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

httpServer.listen(PORT, () => {
  console.log(`\n🛡️  Aegis402 Security Console running at http://localhost:${PORT}`);
  console.log(`📡 Indexing Soroban Contract: ${AEGIS_CONTRACT_ID} (Stellar Testnet)\n`);
});
