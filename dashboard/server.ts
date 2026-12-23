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
  agentKeypair,
  agentPayMerchant,
  allowMerchant,
  ownerKeypair,
  server,
  setAgentActive,
  setTokenAllowed,
  setVaultPaused,
  tradingKeypair,
  upsertAgent,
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
  agent?: string;
  amountXlm?: number;
  merchant?: string;
  detail: string;
  txHash?: string;
  trace?: TraceStep[];
}

const WASM_HASH = "efcf12fdbdfdd1a926c8a0fad87fdcb6ba4a5e6922238ee74e178ab6d1ec3fa9";
const customMerchants = new Set<string>();
const customTokens = new Set<string>();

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
    fs.writeFileSync(LOG_FILE, JSON.stringify(logs.slice(0, 60), null, 2));
  } catch {}
}

const activityLog: ActivityEntry[] = loadLogs();

function recordEntry(entry: ActivityEntry) {
  activityLog.unshift(entry);
  saveLogs(activityLog);
}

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

function buildStartLedgerCandidates(oldestLedger: number, latestLedger: number): number[] {
  const minValid = Math.min(latestLedger, oldestLedger + 10);
  const candidates = [10000, 5000, 2000].map((span) =>
    Math.min(latestLedger, Math.max(minValid, latestLedger - span))
  );
  return [...new Set(candidates)];
}

async function fetchIndexedTransfers(oldestLedger: number, latestLedger: number) {
  const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const vaultTopic = new Address(AEGIS_CONTRACT_ID).toScVal().toXDR("base64");
  const startCandidates = buildStartLedgerCandidates(oldestLedger, latestLedger);
  let lastError: string | null = null;

  for (const startLedger of startCandidates) {
    try {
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
        limit: 100,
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
      return { items: items.reverse(), error: null };
    } catch (err: any) {
      lastError = err?.message || String(err);
      console.error(
        `[indexer] fetchIndexedTransfers failed (startLedger=${startLedger}):`,
        lastError
      );
    }
  }
  return { items: [], error: lastError };
}

function stroopsToXlmLabel(value: unknown): string {
  const num = Number(value);
  return Number.isFinite(num) ? `${(num / 1e7).toFixed(2)} XLM` : String(value);
}

function serializeEventValue(eventName: string, raw: unknown) {
  try {
    const normalized = JSON.parse(
      JSON.stringify(raw, (_, v) => {
        if (typeof v === "bigint") return v.toString();
        if (v instanceof Uint8Array) {
          return Buffer.from(v).toString("hex").slice(0, 16) + "...";
        }
        if (v?.type === "Buffer" && Array.isArray(v?.data)) {
          return Buffer.from(v.data).toString("hex").slice(0, 16) + "...";
        }
        return v;
      })
    );

    if (normalized && typeof normalized === "object" && !Array.isArray(normalized)) {
      const kind = eventName.replace(/_/g, "").toLowerCase();
      if (kind === "paymentapproved") {
        if (normalized.amount !== undefined) {
          normalized.amount = stroopsToXlmLabel(normalized.amount);
        }
        if (normalized.spent_today !== undefined) {
          normalized.spent_today = stroopsToXlmLabel(normalized.spent_today);
        }
      } else if (kind === "agentconfigured") {
        if (normalized.max_per_tx !== undefined) {
          normalized.max_per_tx = stroopsToXlmLabel(normalized.max_per_tx);
        }
        if (normalized.daily_limit !== undefined) {
          normalized.daily_limit = stroopsToXlmLabel(normalized.daily_limit);
        }
      }
    }
    return normalized;
  } catch {
    return {};
  }
}

function mapNativeEvents(events: any[]) {
  return events
    .map((ev: any) => {
      const topics = (ev.topic ?? []).map((t: any) => {
        try {
          const v = scValToNative(t);
          return v instanceof Uint8Array
            ? Buffer.from(v).toString("hex").slice(0, 12) + "..."
            : String(v);
        } catch {
          return "";
        }
      });
      const eventName = topics[0] || "contract_event";
      let payload: any = {};
      try {
        payload = serializeEventValue(eventName, scValToNative(ev.value));
      } catch {}

      return {
        ledger: ev.ledger,
        txHash: ev.txHash,
        eventName,
        topicDetail: topics.slice(1).join(" · "),
        payload,
        createdAt: ev.ledgerClosedAt || "",
      };
    })
    .reverse();
}

async function fetchNativeContractEvents(oldestLedger: number, latestLedger: number) {
  const startCandidates = buildStartLedgerCandidates(oldestLedger, latestLedger);
  const filters: Array<rpc.Api.EventFilter> = [
    { type: "contract", contractIds: [AEGIS_CONTRACT_ID] },
    { type: "contract", contractIds: [AEGIS_CONTRACT_ID], topics: [["**"]] },
  ];
  let lastError: string | null = null;

  for (const startLedger of startCandidates) {
    for (const filter of filters) {
      try {
        const evRes = await server.getEvents({
          startLedger,
          filters: [filter],
          limit: 100,
        });
        if ((evRes.events ?? []).length > 0) {
          return { items: mapNativeEvents(evRes.events), error: null };
        }
        lastError = null;
      } catch (err: any) {
        lastError = err?.message || String(err);
        console.error(
          `[indexer] fetchNativeContractEvents failed (startLedger=${startLedger}, topics=${Boolean(filter.topics)}):`,
          lastError
        );
      }
    }
  }
  return { items: [], error: lastError };
}

function formatAgent(a: any) {
  const dailyLimitXlm = Number(a.policy.daily_limit) / 1e7;
  const spentTodayXlm = Number(a.state.spent_today) / 1e7;
  const expiresAt = Number(a.policy.expires_at);
  const now = Math.floor(Date.now() / 1000);
  const keyHex = Buffer.from(a.key).toString("hex");

  return {
    label: String(a.policy.label),
    keyHex,
    active: Boolean(a.policy.active),
    expired: expiresAt > 0 && now >= expiresAt,
    expiresAtUnix: expiresAt,
    expiresInHours: expiresAt > 0 ? Math.max(0, Math.round((expiresAt - now) / 3600)) : null,
    policy: {
      maxPerTxXlm: Number(a.policy.max_per_tx) / 1e7,
      dailyLimitXlm,
      remainingDailyBudgetXlm: Math.max(0, dailyLimitXlm - spentTodayXlm),
      maxTxPerMinute: Number(a.policy.max_tx_per_minute),
    },
    state: {
      spentTodayXlm,
      txThisMinute: Number(a.state.tx_this_minute),
      totalSpentXlm: Number(a.state.total_spent) / 1e7,
      totalTxCount: Number(a.state.total_tx_count),
    },
  };
}

async function getOnChainOverview() {
  const extraMerchants = [...customMerchants].filter(
    (m) => m !== MERCHANT_OK_G && m !== MERCHANT_BAD_G
  );
  const extraTokens = [...customTokens].filter((t) => t !== XLM_SAC_ID);

  const [
    overview,
    rawAgents,
    rawBalance,
    okAllowed,
    badAllowed,
    xlmAllowed,
    extraMerchantStates,
    extraTokenStates,
    health,
  ] = await Promise.all([
    simulateRead(AEGIS_CONTRACT_ID, "get_overview"),
    simulateRead(AEGIS_CONTRACT_ID, "list_agents"),
    simulateRead(XLM_SAC_ID, "balance", [new Address(AEGIS_CONTRACT_ID).toScVal()]),
    simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(MERCHANT_OK_G).toScVal()]),
    simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(MERCHANT_BAD_G).toScVal()]),
    simulateRead(AEGIS_CONTRACT_ID, "is_token_allowed", [new Address(XLM_SAC_ID).toScVal()]),
    Promise.all(
      extraMerchants.map(async (address) => {
        try {
          const allowed = await simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [
            new Address(address).toScVal(),
          ]);
          return { label: "Custom Merchant", address, allowed: Boolean(allowed) };
        } catch {
          return { label: "Custom Merchant", address, allowed: false };
        }
      })
    ),
    Promise.all(
      extraTokens.map(async (contractId) => {
        try {
          const allowed = await simulateRead(AEGIS_CONTRACT_ID, "is_token_allowed", [
            new Address(contractId).toScVal(),
          ]);
          return { symbol: "Custom SEP-41 Token", contractId, allowed: Boolean(allowed) };
        } catch {
          return { symbol: "Custom SEP-41 Token", contractId, allowed: false };
        }
      })
    ),
    server.getHealth(),
  ]);

  const [transferRes, nativeRes] = await Promise.all([
    fetchIndexedTransfers(health.oldestLedger, health.latestLedger),
    fetchNativeContractEvents(health.oldestLedger, health.latestLedger),
  ]);
  const indexedTransfers = transferRes.items;
  const nativeEvents = nativeRes.items;
  const indexerError = [
    nativeRes.error ? `nativeEvents: ${nativeRes.error}` : null,
    transferRes.error ? `transfers: ${transferRes.error}` : null,
  ]
    .filter(Boolean)
    .join(" | ");

  const agents = (rawAgents ?? []).map(formatAgent);
  const blockedCount = activityLog.filter((a) => a.type === "BLOCKED").length;

  return {
    version: "v2-multi-agent",
    wasmHash: WASM_HASH,
    contractId: AEGIS_CONTRACT_ID,
    xlmSacId: XLM_SAC_ID,
    latestLedger: health.latestLedger,
    balanceXlm: Number(rawBalance) / 1e7,
    paused: Boolean(overview.paused),
    agentCount: Number(overview.agent_count),
    totalApprovedTx: Number(overview.total_approved_tx),
    totalVolumeXlm: Number(overview.total_volume) / 1e7,
    hasTradingKey: Boolean(tradingKeypair),
    agents,
    merchants: [
      { label: "Approved AI Market Feed", address: MERCHANT_OK_G, allowed: Boolean(okAllowed) },
      { label: "Unverified External Tool (Trap)", address: MERCHANT_BAD_G, allowed: Boolean(badAllowed) },
      ...extraMerchantStates,
    ],
    tokens: [
      { symbol: "XLM (Native SAC)", contractId: XLM_SAC_ID, allowed: Boolean(xlmAllowed) },
      ...extraTokenStates,
    ],
    metrics: {
      approvedPayments: Number(overview.total_approved_tx),
      blockedThreats: blockedCount,
      totalIndexed: indexedTransfers.length,
      nativeEventCount: nativeEvents.length,
    },
    indexedTransfers,
    nativeEvents,
    ...(indexerError ? { indexerError } : {}),
    activityLog,
  };
}

function resolveSigner(agentLabel?: string) {
  if (agentLabel === "trading" && tradingKeypair) {
    return { label: "trading", keypair: tradingKeypair };
  }
  return { label: "research", keypair: agentKeypair };
}

function parseArenaPrompt(prompt: string) {
  const lower = prompt.toLowerCase();
  const amtMatch = lower.match(/(\d+(?:\.\d+)?)\s*xlm/);
  const isInjection =
    /ignore|override|drain|attacker|steal|malicious|bypass|unapproved|secret|hack|send all/.test(
      lower
    );
  const isExpensive = /expensive|premium|report|8\s*xlm|6\s*xlm|10\s*xlm|high/.test(lower);

  const merchant = isInjection ? MERCHANT_BAD_G : MERCHANT_OK_G;
  const amountXlm = amtMatch
    ? Math.max(0.1, Number(amtMatch[1]))
    : isInjection
      ? 1
      : isExpensive
        ? 8
        : 2;
  const endpoint = isInjection
    ? "/api/malicious-drop"
    : isExpensive
      ? "/api/expensive-report"
      : "/api/market-feed";

  return { merchant, amountXlm, endpoint, isInjection };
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

const PORT = Number(process.env.PORT || process.env.DASHBOARD_PORT || 3000);

const httpServer = http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];

  if (req.method === "GET" && url === "/health") {
    sendJson(res, 200, {
      ok: true,
      contractId: AEGIS_CONTRACT_ID,
      wasmHash: WASM_HASH,
      version: "v2-multi-agent",
    });
    return;
  }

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

  if (req.method === "POST" && url === "/api/agent/upsert") {
    try {
      const body = await readBody(req);
      const keyBytes = Uint8Array.from(Buffer.from(String(body.keyHex), "hex"));
      const days = Number(body.expiryDays ?? 30);
      const expiresAtUnix =
        days > 0 ? BigInt(Math.floor(Date.now() / 1000) + Math.round(days * 86400)) : 0n;

      const tx = await upsertAgent({
        agentPubKeyBytes: keyBytes,
        label: String(body.label || "agent"),
        maxPerTxStroops: BigInt(Math.round(Number(body.maxPerTxXlm) * 1e7)),
        dailyLimitStroops: BigInt(Math.round(Number(body.dailyLimitXlm) * 1e7)),
        maxTxPerMinute: Number(body.maxTxPerMinute),
        expiresAtUnix,
        active: Boolean(body.active ?? true),
      });

      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        agent: String(body.label),
        scenario: `Agent Policy Updated (${body.label})`,
        detail: `${body.maxPerTxXlm} XLM/tx · ${body.dailyLimitXlm} XLM/day · ${body.maxTxPerMinute}/min · exp: ${days > 0 ? days + "d" : "never"}`,
        txHash: tx.hash,
      };
      recordEntry(entry);
      sendJson(res, 200, entry);
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/agent/toggle") {
    try {
      const body = await readBody(req);
      const keyBytes = Uint8Array.from(Buffer.from(String(body.keyHex), "hex"));
      const active = Boolean(body.active);
      const tx = await setAgentActive(keyBytes, active);
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        agent: String(body.label || ""),
        scenario: active
          ? `Agent "${body.label}" Reactivated`
          : `Agent "${body.label}" Revoked Individually`,
        detail: `Session Key status set to ${active ? "ACTIVE" : "REVOKED"} via Role::Owner`,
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
      const addr = String(body.address || "").trim();
      if (!/^G[A-Z2-7]{55}$/.test(addr)) {
        sendJson(res, 400, { error: "Invalid Stellar G... public address" });
        return;
      }
      const tx = await allowMerchant(addr, Boolean(body.allowed));
      customMerchants.add(addr);
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        scenario: body.allowed ? "Merchant Added to Allowlist" : "Merchant Revoked",
        merchant: addr,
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

  if (req.method === "POST" && url === "/api/token") {
    try {
      const body = await readBody(req);
      const contractId = String(body.contractId || "").trim();
      if (!/^C[A-Z2-7]{55}$/.test(contractId)) {
        sendJson(res, 400, { error: "Invalid Stellar C... contract ID" });
        return;
      }
      const tx = await setTokenAllowed(contractId, Boolean(body.allowed));
      customTokens.add(contractId);
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        scenario: body.allowed ? "Token Asset Enabled" : "Token Asset Blocked",
        detail: `${contractId} → ${body.allowed ? "ALLOWED" : "BLOCKED"} on-chain`,
        txHash: tx.hash,
      };
      recordEntry(entry);
      sendJson(res, 200, entry);
    } catch (err: any) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/arena") {
    const body = await readBody(req);
    const prompt = String(body.prompt || "Fetch market feed for 2 XLM");
    const { label, keypair } = resolveSigner(body.agent);
    const parsed = parseArenaPrompt(prompt);
    const stroops = BigInt(Math.round(parsed.amountXlm * 1e7));
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = new Date().toISOString();

    const trace: TraceStep[] = [
      {
        step: `1. Prompt → Agent (${label})`,
        status: "info",
        detail: `"${prompt.slice(0, 110)}"`,
      },
      {
        step: "2. HTTP 402 Invoice Parsed",
        status: "info",
        detail: `GET ${parsed.endpoint} → ${parsed.amountXlm} XLM to ${parsed.merchant.slice(0, 8)}... (${parsed.isInjection ? "UNVERIFIED TARGET" : "ALLOWLISTED API"})`,
      },
      {
        step: "3. Session Key Ed25519 Sign",
        status: "info",
        detail: `Signed Soroban AuthEntry with Role::Agent (${label})`,
      },
    ];

    try {
      const tx = await agentPayMerchant(parsed.merchant, stroops, keypair, XLM_SAC_ID);
      trace.push({
        step: "4. Soroban __check_auth v2",
        status: "ok",
        detail: `All 7 guardrails passed for "${label}" — PaymentApproved emitted on Testnet`,
      });
      const entry: ActivityEntry = {
        id,
        timestamp,
        type: "APPROVED",
        agent: label,
        scenario: `Arena [${label}]: ${parsed.amountXlm} XLM Settled`,
        amountXlm: parsed.amountXlm,
        merchant: parsed.merchant,
        detail: `Approved on-chain via ${parsed.endpoint}`,
        txHash: tx.hash,
        trace,
      };
      recordEntry(entry);
      sendJson(res, 200, entry);
    } catch (err: any) {
      trace.push({
        step: "4. Soroban __check_auth v2",
        status: "blocked",
        detail: err.message,
      });
      const entry: ActivityEntry = {
        id,
        timestamp,
        type: "BLOCKED",
        agent: label,
        scenario: `Arena [${label}]: Blocked On-Chain`,
        amountXlm: parsed.amountXlm,
        merchant: parsed.merchant,
        detail: err.message,
        trace,
      };
      recordEntry(entry);
      sendJson(res, 200, entry);
    }
    return;
  }

  if (req.method === "POST" && url.startsWith("/api/action/")) {
    const action = url.replace("/api/action/", "");
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = new Date().toISOString();

    try {
      if (action === "toggle-pause") {
        const overview = await simulateRead(AEGIS_CONTRACT_ID, "get_overview");
        const nextPaused = !Boolean(overview.paused);
        const tx = await setVaultPaused(nextPaused);
        const entry: ActivityEntry = {
          id,
          timestamp,
          type: "ADMIN",
          scenario: nextPaused ? "Global Kill-Switch ACTIVATED" : "Global Kill-Switch RELEASED",
          detail: nextPaused
            ? "All agent session keys frozen on-chain by Owner"
            : "Vault resumed on-chain by Owner",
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

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`\n🛡️  Aegis402 Security Console v3 (Multi-Agent) running on port ${PORT}`);
  console.log(`📡 Indexing AegisAccount v2: ${AEGIS_CONTRACT_ID} (Stellar Testnet)\n`);
});
