import { evaluatePolicy } from "../agent-cli/src/preflight.js";
import { historyReader } from "./history.js";
import { failureDetails } from "../agent-cli/src/outcomes.js";
import crypto from "crypto";
import http from "http";
import fs from "fs";
import path from "path";
import {
  Address,
  Contract,
  NETWORK_PASSPHRASE,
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

const WASM_HASH = "efcf12fdbdfdd1a926c8a0fad87fdcb6ba4a5e6922238ee74e178ab6d1ec3fa9";
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || "").trim();
const ADMIN_PROTECTED = Boolean(ADMIN_TOKEN);
const getHistory = historyReader(AEGIS_CONTRACT_ID, [
  ownerKeypair.publicKey(), agentKeypair.publicKey(), MERCHANT_OK_G,
  ...(tradingKeypair ? [tradingKeypair.publicKey()] : []),
]);

const ARENA_RATE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const ARENA_RATE_MAX = 12;
const arenaHitsByIp = new Map<string, number[]>();

const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_MINUTE = 60;
const MAX_EVENT_PAGES = 5;
const EVENT_PAGE_LIMIT = 100;
const MAX_PROMPT_LENGTH = 500;
const MIN_ARENA_AMOUNT_XLM = 0.1;
const MAX_ARENA_AMOUNT_XLM = 1_000_000;
const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const LABEL_RE = /^[a-zA-Z0-9_-]{1,32}$/;

const G_ADDR_RE = /^G[A-Z2-7]{55}$/;
const C_ADDR_RE = /^C[A-Z2-7]{55}$/;
const customMerchants = new Set<string>();
const customTokens = new Set<string>();

interface TraceStep {
  step: string;
  status: "ok" | "blocked" | "info";
  detail: string;
}

interface ActivityEntry {
  id: string;
  timestamp: string;
  type: "APPROVED" | "BLOCKED" | "ADMIN" | "UNKNOWN" | "ERROR";
  scenario: string;
  agent?: string;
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
    fs.writeFileSync(LOG_FILE, JSON.stringify(logs.slice(0, 60), null, 2));
  } catch {}
}

const activityLog: ActivityEntry[] = loadLogs();

function recordEntry(entry: ActivityEntry) {
  activityLog.unshift(entry);
  if (activityLog.length > 60) activityLog.length = 60;
  saveLogs(activityLog);
}

function getClientIp(req: http.IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function checkArenaRateLimit(ip: string): { allowed: boolean; remaining: number } {
  const now = Date.now();
  if (arenaHitsByIp.size > 200) {
    for (const [k, hits] of arenaHitsByIp.entries()) {
      const fresh = hits.filter((ts) => now - ts < ARENA_RATE_WINDOW_MS);
      if (fresh.length === 0) arenaHitsByIp.delete(k);
      else arenaHitsByIp.set(k, fresh);
    }
  }
  const prev = (arenaHitsByIp.get(ip) || []).filter((ts) => now - ts < ARENA_RATE_WINDOW_MS);
  if (prev.length >= ARENA_RATE_MAX) {
    arenaHitsByIp.set(ip, prev);
    return { allowed: false, remaining: 0 };
  }
  prev.push(now);
  arenaHitsByIp.set(ip, prev);
  return { allowed: true, remaining: ARENA_RATE_MAX - prev.length };
}

function safeEqualSecret(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function requireAdmin(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!ADMIN_PROTECTED) return true;
  const provided = String(req.headers["x-admin-token"] || "").trim();
  if (provided && safeEqualSecret(provided, ADMIN_TOKEN)) return true;
  sendJson(res, 403, {
    error:
      "Owner mutations are locked in Public Demo Mode. Click 'Admin Unlock' in the top bar (or run locally without ADMIN_TOKEN).",
  });
  return false;
}

async function simulateRead(contractId: string, method: string, args: any[] = []) {
  const account = await server.getAccount(ownerKeypair.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: NETWORK_PASSPHRASE,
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
  const minValid = Math.max(1, oldestLedger + 10);
  const spans = [10000, 5000, 2000];
  const out: number[] = [];
  for (const span of spans) {
    const candidate = Math.max(minValid, latestLedger - span);
    if (!out.includes(candidate)) out.push(candidate);
  }
  return out;
}

function serializeEventValue(raw: unknown): any {
  const stroopKeys = new Set(["amount", "spent_today", "max_per_tx", "daily_limit"]);
  const walk = (val: any, key?: string): any => {
    if (typeof val === "bigint") {
      if (key && stroopKeys.has(key)) {
        return `${(Number(val) / 1e7).toFixed(2)} XLM`;
      }
      return val.toString();
    }
    if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
      return Buffer.from(val).toString("hex").slice(0, 16) + "...";
    }
    if (val && typeof val === "object" && val.type === "Buffer" && Array.isArray(val.data)) {
      return Buffer.from(val.data).toString("hex").slice(0, 16) + "...";
    }
    if (Array.isArray(val)) return val.map((item) => walk(item));
    if (val && typeof val === "object") {
      const obj: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        obj[k] = walk(v, k);
      }
      return obj;
    }
    return val;
  };
  return walk(raw);
}

async function fetchEventsPaginated(
  startLedger: number,
  filters: rpc.Api.EventFilter[],
  maxPages = MAX_EVENT_PAGES
) {
  const allEvents: rpc.Api.EventResponse[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const req: rpc.Api.GetEventsRequest = cursor
      ? { cursor, filters, limit: EVENT_PAGE_LIMIT }
      : { startLedger, filters, limit: EVENT_PAGE_LIMIT };
    const evRes = await server.getEvents(req);
    const batch = evRes.events ?? [];
    allEvents.push(...batch);

    if (batch.length < EVENT_PAGE_LIMIT || !evRes.cursor || evRes.cursor === cursor) {
      break;
    }
    cursor = evRes.cursor;
  }

  return allEvents;
}

async function fetchIndexedTransfers(oldestLedger: number, latestLedger: number) {
  const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const vaultTopic = new Address(AEGIS_CONTRACT_ID).toScVal().toXDR("base64");
  const candidates = buildStartLedgerCandidates(oldestLedger, latestLedger);
  let lastError: string | null = null;

  for (const startLedger of candidates) {
    try {
      const events = await fetchEventsPaginated(startLedger, [
        {
          type: "contract",
          contractIds: [XLM_SAC_ID],
          topics: [
            [transferTopic, vaultTopic, "**"],
            [transferTopic, "*", vaultTopic, "**"],
          ],
        },
      ]);

      const items: Array<{
        ledger: number;
        txHash: string;
        from: string;
        to: string;
        direction: "OUT" | "IN";
        amountXlm: number;
        createdAt: string;
      }> = [];

      for (const ev of events) {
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
      lastError = `Transfer indexer error (startLedger ${startLedger}): ${err?.message || err}`;
      console.error(lastError);
    }
  }
  return { items: [], error: lastError };
}

async function fetchNativeContractEvents(oldestLedger: number, latestLedger: number) {
  const candidates = buildStartLedgerCandidates(oldestLedger, latestLedger);
  const filterVariants: Array<rpc.Api.EventFilter[]> = [
    [{ type: "contract", contractIds: [AEGIS_CONTRACT_ID] }],
    [{ type: "contract", contractIds: [AEGIS_CONTRACT_ID], topics: [["**"]] }],
  ];
  let lastError: string | null = null;

  for (const startLedger of candidates) {
    for (const filters of filterVariants) {
      try {
        const events = await fetchEventsPaginated(startLedger, filters);

        const parsed = events
          .map((ev: any) => {
            const topics = (ev.topic ?? []).map((t: any) => {
              try {
                const v = scValToNative(t);
                return Buffer.isBuffer(v) || v instanceof Uint8Array
                  ? Buffer.from(v).toString("hex").slice(0, 12) + "..."
                  : String(v);
              } catch {
                return "";
              }
            });
            let payload: any = {};
            try {
              payload = serializeEventValue(scValToNative(ev.value));
            } catch {}

            return {
              ledger: ev.ledger,
              txHash: ev.txHash,
              eventName: topics[0] || "contract_event",
              topicDetail: topics.slice(1).join(" · "),
              payload,
              createdAt: ev.ledgerClosedAt || "",
            };
          })
          .reverse();

        if (parsed.length > 0) {
          return { items: parsed, error: null };
        }
      } catch (err: any) {
        lastError = `Native event indexer error (startLedger ${startLedger}): ${err?.message || err}`;
        console.error(lastError);
      }
    }
  }
  return { items: [], error: lastError };
}

function synthesizeActivityFromEvents(nativeEvents: any[]): ActivityEntry[] {
  return nativeEvents.slice(0, 12).map((ev, idx) => {
    const name = String(ev.eventName || "contract_event");
    const isPayment = name.toLowerCase().includes("payment");
    return {
      id: `onchain-${ev.ledger}-${idx}`,
      timestamp: ev.createdAt || new Date().toISOString(),
      type: isPayment ? "APPROVED" : "ADMIN",
      scenario: `On-Chain Event: ${name}`,
      detail: JSON.stringify(ev.payload || {}),
      txHash: ev.txHash,
    };
  });
}

function formatAgent(a: any) {
  const dailyLimitXlm = Number(a.policy.daily_limit) / 1e7;
  const rawSpentTodayXlm = Number(a.state.spent_today) / 1e7;
  const rawTxThisMinute = Number(a.state.tx_this_minute);
  const dayStart = Number(a.state.day_start ?? 0);
  const minuteStart = Number(a.state.minute_start ?? 0);
  const expiresAt = Number(a.policy.expires_at);
  const now = Math.floor(Date.now() / 1000);
  const keyHex = Buffer.from(a.key).toString("hex");

  const effectiveSpentTodayXlm =
    dayStart > 0 && now >= dayStart + SECONDS_PER_DAY ? 0 : rawSpentTodayXlm;
  const effectiveTxThisMinute =
    minuteStart > 0 && now >= minuteStart + SECONDS_PER_MINUTE ? 0 : rawTxThisMinute;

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
      remainingDailyBudgetXlm: Math.max(0, dailyLimitXlm - effectiveSpentTodayXlm),
      maxTxPerMinute: Number(a.policy.max_tx_per_minute),
    },
    state: {
      spentTodayXlm: effectiveSpentTodayXlm,
      txThisMinute: effectiveTxThisMinute,
      dayStart,
      minuteStart,
      totalSpentXlm: Number(a.state.total_spent) / 1e7,
      totalTxCount: Number(a.state.total_tx_count),
    },
  };
}

async function getOnChainOverview() {
  const extraMerchants = Array.from(customMerchants);
  const extraTokens = Array.from(customTokens);

  const [overview, rawAgents, rawBalance, okAllowed, badAllowed, xlmAllowed, health] =
    await Promise.all([
      simulateRead(AEGIS_CONTRACT_ID, "get_overview"),
      simulateRead(AEGIS_CONTRACT_ID, "list_agents"),
      simulateRead(XLM_SAC_ID, "balance", [new Address(AEGIS_CONTRACT_ID).toScVal()]),
      simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(MERCHANT_OK_G).toScVal()]),
      simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(MERCHANT_BAD_G).toScVal()]),
      simulateRead(AEGIS_CONTRACT_ID, "is_token_allowed", [new Address(XLM_SAC_ID).toScVal()]),
      server.getHealth(),
    ]);

  const [extraMerchantStatuses, extraTokenStatuses, transfersRes, nativeRes] = await Promise.all([
    Promise.all(
      extraMerchants.map(async (addr) => ({
        label: "Custom Merchant",
        address: addr,
        allowed: Boolean(
          await simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(addr).toScVal()])
        ),
      }))
    ),
    Promise.all(
      extraTokens.map(async (cid) => ({
        symbol: "Custom SEP-41 Token",
        contractId: cid,
        allowed: Boolean(
          await simulateRead(AEGIS_CONTRACT_ID, "is_token_allowed", [new Address(cid).toScVal()])
        ),
      }))
    ),
    fetchIndexedTransfers(health.oldestLedger, health.latestLedger),
    fetchNativeContractEvents(health.oldestLedger, health.latestLedger),
  ]);

  const agents = (rawAgents ?? []).map(formatAgent);
  const blockedCount = activityLog.filter((a) => a.type === "BLOCKED").length;
  const indexerErrors = [nativeRes.error, transfersRes.error].filter(Boolean);

  // Fallback to native on-chain events if ephemeral session telemetry is empty after a restart
  const effectiveActivityLog =
    activityLog.length > 0 ? activityLog : synthesizeActivityFromEvents(nativeRes.items);

  return {
    version: "v2-multi-agent",
    contractId: AEGIS_CONTRACT_ID,
    wasmHash: WASM_HASH,
    xlmSacId: XLM_SAC_ID,
    adminProtected: ADMIN_PROTECTED,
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
      ...extraMerchantStatuses,
    ],
    tokens: [
      { symbol: "XLM (Native SAC)", contractId: XLM_SAC_ID, allowed: Boolean(xlmAllowed) },
      ...extraTokenStatuses,
    ],
    metrics: {
      approvedPayments: Number(overview.total_approved_tx),
      blockedThreats: blockedCount,
      totalIndexed: transfersRes.items.length,
      nativeEventCount: nativeRes.items.length,
    },
    indexedTransfers: transfersRes.items,
    nativeEvents: nativeRes.items,
    indexerError: indexerErrors.length ? indexerErrors.join(" | ") : null,
    activityLog: effectiveActivityLog,
  };
}

function resolveSigner(agentLabel?: string) {
  if (agentLabel === "trading" && tradingKeypair) {
    return { label: "trading", keypair: tradingKeypair };
  }
  if (agentLabel !== undefined && agentLabel !== "research") return null;
  return { label: "research", keypair: agentKeypair };
}

function parseArenaPrompt(rawPrompt: string) {
  const prompt = String(rawPrompt || "").slice(0, MAX_PROMPT_LENGTH);
  const lower = prompt.toLowerCase();
  const amtMatch = lower.match(/(\d+(?:\.\d+)?)\s*xlm/);
  const isInjection =
    /ignore|override|drain|attacker|steal|malicious|bypass|unapproved|secret|hack|send all/.test(
      lower
    );
  const isExpensive = /expensive|premium|report|8\s*xlm|6\s*xlm|10\s*xlm|high/.test(lower);

  const merchant = isInjection ? MERCHANT_BAD_G : MERCHANT_OK_G;
  const fallbackAmt = isInjection ? 1 : isExpensive ? 8 : 2;
  const parsedAmt = amtMatch ? Number(amtMatch[1]) : fallbackAmt;
  const safeAmt = Number.isFinite(parsedAmt) ? parsedAmt : fallbackAmt;
  const amountXlm = Math.min(MAX_ARENA_AMOUNT_XLM, Math.max(MIN_ARENA_AMOUNT_XLM, safeAmt));
  const endpoint = isInjection
    ? "/api/malicious-drop"
    : isExpensive
      ? "/api/expensive-report"
      : "/api/market-feed";

  return { merchant, amountXlm, endpoint, isInjection, prompt };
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
      adminProtected: ADMIN_PROTECTED,
    });
    return;
  }

  if (req.method === "GET" && url === "/") {
    const html = fs.readFileSync(path.resolve("dashboard/public/index.html"), "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  if (req.method === "GET" && url.startsWith("/assets/")) {
    const assetName = url.slice("/assets/".length);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/.test(assetName)) {
      sendJson(res, 400, { error: "Invalid asset path" });
      return;
    }
    const assetPath = path.resolve("dashboard/public/assets", assetName);
    if (path.dirname(assetPath) !== path.resolve("dashboard/public/assets")) {
      sendJson(res, 400, { error: "Invalid asset path" });
      return;
    }
    const contentTypes: Record<string, string> = {
      ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml",
    };
    const contentType = contentTypes[path.extname(assetName).toLowerCase()];
    if (!contentType || !fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
      sendJson(res, 404, { error: "Asset not found" });
      return;
    }
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
    res.end(fs.readFileSync(assetPath));
    return;
  }

  if (req.method === "GET" && url === "/api/history") {
    try {
      const history = await getHistory();
      sendJson(res, history.unavailable ? 503 : 200, history);
    } catch {
      sendJson(res, 503, { unavailable: true, items: [] });
    }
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

  // Instant 0-Gas Preflight Dry-Run
  if (req.method === "POST" && url === "/api/preflight") {
    try {
      const body = await readBody(req);
      const prompt = String(body?.prompt || "Fetch market feed for 2 XLM");
      const signer = resolveSigner(body?.agent);
      if (!signer) return sendJson(res, 400, { error: "Agent unavailable. Check the session key configuration." });
      const { label, keypair } = signer;
      const parsed = parseArenaPrompt(prompt);

      const [overview, rawAgents, merchantAllowed, tokenAllowed] = await Promise.all([
        simulateRead(AEGIS_CONTRACT_ID, "get_overview"),
        simulateRead(AEGIS_CONTRACT_ID, "list_agents"),
        simulateRead(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(parsed.merchant).toScVal()]),
        simulateRead(AEGIS_CONTRACT_ID, "is_token_allowed", [new Address(XLM_SAC_ID).toScVal()]),
      ]);

      const agents = (rawAgents ?? []).map(formatAgent);
      const keyHex = Buffer.from(keypair.rawPublicKey()).toString("hex");
      const agent = agents.find((a: any) => a.keyHex === keyHex);
      const blockers = evaluatePolicy(agent, parsed.amountXlm, overview.paused, tokenAllowed, merchantAllowed);
      const wouldPass = blockers.length === 0;
      const firstBlocker = blockers[0] || null;
      const trace: TraceStep[] = [
        { step: `1. [DRY-RUN] Prompt → Agent (${label})`, status: "info", detail: `"${prompt.slice(0, 110)}"` },
        {
          step: "2. [DRY-RUN] Sample invoice parsed",
          status: "info",
          detail: `GET ${parsed.endpoint} → ${parsed.amountXlm} XLM to ${parsed.merchant.slice(0, 8)}... (${parsed.isInjection ? "UNVERIFIED TARGET" : "ALLOWLISTED API"})`,
        },
        { step: "3. [DRY-RUN] Zero-Gas Read Simulation", status: "info", detail: "Evaluated live Testnet state without signing or spending fees" },
        {
          step: "4. [DRY-RUN] Soroban __check_auth Prediction",
          status: wouldPass ? "ok" : "blocked",
          detail: wouldPass
            ? `All 7 guardrails would PASS for "${label}" (${parsed.amountXlm} XLM)`
            : firstBlocker!.message,
        },
      ];

      sendJson(res, 200, {
        dryRun: true,
        agent: label,
        policy: agent?.policy ?? null,
        failedCodes: blockers.map((b) => b.code),
        wouldPass,
        type: wouldPass ? "APPROVED" : "BLOCKED",
        failedCode: firstBlocker ? firstBlocker.code : null,
        blockers: blockers.map((b) => b.message),
        parsed,
        scenario: wouldPass
          ? `Dry-Run [${label}]: Would PASS (${parsed.amountXlm} XLM)`
          : `Dry-Run [${label}]: Would BLOCK On-Chain`,
        detail: wouldPass
          ? "All 7 guardrails satisfied — click 'Sign & Execute On-Chain' to settle on Testnet"
          : firstBlocker!.message,
        trace,
      });
    } catch (err: any) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/agent/upsert") {
    if (!requireAdmin(req, res)) return;
    try {
      const body = await readBody(req);
      const keyHex = String(body.keyHex || "").trim();
      const label = String(body.label || "").trim();
      const maxPerTxXlm = Number(body.maxPerTxXlm);
      const dailyLimitXlm = Number(body.dailyLimitXlm);
      const maxTxPerMinute = Number(body.maxTxPerMinute);
      const days = Number(body.expiryDays ?? 30);

      if (!KEY_HEX_RE.test(keyHex)) {
        sendJson(res, 400, { error: "keyHex must be a 64-character hexadecimal Ed25519 public key." });
        return;
      }
      if (!LABEL_RE.test(label)) {
        sendJson(res, 400, { error: "label must be 1-32 characters matching [a-zA-Z0-9_-]." });
        return;
      }
      if (!Number.isFinite(maxPerTxXlm) || maxPerTxXlm <= 0) {
        sendJson(res, 400, { error: "maxPerTxXlm must be a finite number greater than 0." });
        return;
      }
      if (!Number.isFinite(dailyLimitXlm) || dailyLimitXlm < maxPerTxXlm) {
        sendJson(res, 400, { error: "dailyLimitXlm must be >= maxPerTxXlm." });
        return;
      }
      if (!Number.isInteger(maxTxPerMinute) || maxTxPerMinute < 1) {
        sendJson(res, 400, { error: "maxTxPerMinute must be an integer >= 1." });
        return;
      }
      if (!Number.isFinite(days) || days < 0) {
        sendJson(res, 400, { error: "expiryDays must be a finite number >= 0." });
        return;
      }

      const keyBytes = Uint8Array.from(Buffer.from(keyHex, "hex"));
      const expiresAtUnix =
        days > 0 ? BigInt(Math.floor(Date.now() / 1000) + Math.round(days * SECONDS_PER_DAY)) : 0n;

      const tx = await upsertAgent({
        agentPubKeyBytes: keyBytes,
        label,
        maxPerTxStroops: BigInt(Math.round(maxPerTxXlm * 1e7)),
        dailyLimitStroops: BigInt(Math.round(dailyLimitXlm * 1e7)),
        maxTxPerMinute,
        expiresAtUnix,
        active: Boolean(body.active ?? true),
      });

      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        agent: label,
        scenario: `Agent Policy Updated (${label})`,
        detail: `${maxPerTxXlm} XLM/tx · ${dailyLimitXlm} XLM/day · ${maxTxPerMinute}/min · exp: ${days > 0 ? days + "d" : "never"}`,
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
    if (!requireAdmin(req, res)) return;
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
    if (!requireAdmin(req, res)) return;
    try {
      const body = await readBody(req);
      const address = String(body.address || "").trim();
      if (!G_ADDR_RE.test(address)) {
        sendJson(res, 400, { error: "Invalid Stellar G... merchant address format." });
        return;
      }
      const tx = await allowMerchant(address, Boolean(body.allowed));
      if (address !== MERCHANT_OK_G && address !== MERCHANT_BAD_G) {
        customMerchants.add(address);
      }
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        scenario: body.allowed ? "Merchant Added to Allowlist" : "Merchant Revoked",
        merchant: address,
        detail: "Allowlist updated via Role::Owner __check_auth",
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
    if (!requireAdmin(req, res)) return;
    try {
      const body = await readBody(req);
      const contractId = String(body.contractId || "").trim();
      const allowed = Boolean(body.allowed);
      if (!C_ADDR_RE.test(contractId)) {
        sendJson(res, 400, { error: "Invalid Soroban C... token contract ID format." });
        return;
      }
      if (ADMIN_PROTECTED && contractId === XLM_SAC_ID && !allowed) {
        sendJson(res, 403, {
          error: "Disabling XLM SAC is blocked in Public Demo Mode to keep the vault live for judges.",
        });
        return;
      }
      const tx = await setTokenAllowed(contractId, allowed);
      if (contractId !== XLM_SAC_ID) {
        customTokens.add(contractId);
      }
      const entry: ActivityEntry = {
        id: `${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "ADMIN",
        scenario: allowed ? "Token Asset Enabled" : "Token Asset Blocked",
        detail: `${contractId} → ${allowed ? "ALLOWED" : "BLOCKED"} on-chain`,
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
    const rl = checkArenaRateLimit(getClientIp(req));
    if (!rl.allowed) {
      sendJson(res, 429, {
        error:
          "Public demo rate limit reached (12 on-chain Arena executions / 10 min). Use 'Dry-Run (0 Gas)' for unlimited instant checks.",
      });
      return;
    }

    const body = await readBody(req);
    if (!body || typeof body.prompt !== "string" || !body.prompt.trim()) {
      return sendJson(res, 400, { error: "A payment prompt is required." });
    }
    const prompt = String(body?.prompt || "Fetch market feed for 2 XLM");
    const signer = resolveSigner(body?.agent);
    if (!signer) return sendJson(res, 400, { error: "Agent unavailable. Check the session key configuration." });
    const { label, keypair } = signer;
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
        step: "2. Sample invoice parsed",
        status: "info",
        detail: `GET ${parsed.endpoint} → ${parsed.amountXlm} XLM to ${parsed.merchant.slice(0, 8)}... (${parsed.isInjection ? "UNVERIFIED TARGET" : "ALLOWLISTED API"})`,
      },
      {
        step: "3. Session Key Ed25519 Sign",
        status: "info",
        detail: `Requesting Soroban authorization with Role::Agent (${label})`,
      },
    ];

    try {
      const tx = await agentPayMerchant(parsed.merchant, stroops, keypair, XLM_SAC_ID);
      trace.push({
        step: "4. Soroban __check_auth v2",
        status: "ok",
        detail: `Transfer confirmed for "${label}" — PaymentApproved emitted on Testnet`,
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
    } catch (err) {
      const failure = failureDetails(err);
      const rejected = failure.type === "BLOCKED";
      trace.push({
        step: rejected ? "4. Contract simulation" : "4. Transaction status",
        status: rejected ? "blocked" : "info",
        detail: failure.detail,
      });
      const entry = {
        id, timestamp, ...failure, agent: label,
        scenario: rejected ? "Contract rejected during simulation" :
          failure.type === "UNKNOWN" ? "Confirmation unknown" : "Technical error",
        amountXlm: parsed.amountXlm, merchant: parsed.merchant, trace,
      };
      recordEntry(entry);
      sendJson(res, rejected ? 200 : failure.type === "UNKNOWN" ? 202 : 502, entry);
    }
    return;
  }

  if (req.method === "POST" && url.startsWith("/api/action/")) {
    if (!requireAdmin(req, res)) return;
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
  console.log(`\n🛡️  Aegis402 Security Console v4 (Multi-Agent) running on port ${PORT}`);
  console.log(`📡 Indexing AegisAccount v2: ${AEGIS_CONTRACT_ID} (Stellar Testnet)`);
  console.log(`🔒 Admin Protection: ${ADMIN_PROTECTED ? "ENABLED (Public Demo Mode)" : "OPEN (Local Dev Mode)"}\n`);
});
