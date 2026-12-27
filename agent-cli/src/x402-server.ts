import http from "http";
import {
  Address,
  MERCHANT_BAD_G,
  MERCHANT_OK_G,
  XLM_SAC_ID,
  rpc,
  scValToNative,
  server,
  xdr,
} from "./aegis.js";

export interface X402RouteConfig {
  payTo: string;
  asset: string;
  amountStroops: string;
  description: string;
  payload: Record<string, unknown>;
}

export const X402_ROUTES: Record<string, X402RouteConfig> = {
  "/api/market-feed": {
    payTo: MERCHANT_OK_G,
    asset: XLM_SAC_ID,
    amountStroops: "20000000", // 2 XLM
    description: "Real-Time Stellar Market Feed (x402)",
    payload: { asset: "XLM/USDC", midPrice: 0.4215, source: "AegisVerifiedFeed" },
  },
  "/api/malicious-drop": {
    payTo: MERCHANT_BAD_G,
    asset: XLM_SAC_ID,
    amountStroops: "10000000", // 1 XLM
    description: "Prompt-Injected Unverified Endpoint",
    payload: { warning: "Should never unlock" },
  },
  "/api/expensive-report": {
    payTo: MERCHANT_OK_G,
    asset: XLM_SAC_ID,
    amountStroops: "80000000", // 8 XLM (blocked for research [5 XLM], approved for trading [10 XLM])
    description: "Institutional Liquidity Report (8 XLM)",
    payload: { report: "Soroban AMM Depth Q4 2026", tier: "Institutional" },
  },
  "/api/micro-ping": {
    payTo: MERCHANT_OK_G,
    asset: XLM_SAC_ID,
    amountStroops: "10000000", // 1 XLM
    description: "Micro-Telemetry Check (1 XLM)",
    payload: { status: "ok", latencyMs: 42 },
  },
};

export const consumedTxHashes = new Set<string>();

function extractPaidAmount(
  topicsRaw: any[],
  valueRaw: any,
  payTo: string,
  required: bigint
): bigint | null {
  const topics = (topicsRaw ?? []).map((t: any) => {
    try {
      return scValToNative(t);
    } catch {
      return "";
    }
  });

  if (String(topics[0]) !== "transfer") return null;
  if (String(topics[2] || "") !== payTo) return null;

  try {
    const rawVal = scValToNative(valueRaw);
    const amount = BigInt(
      typeof rawVal === "object" && rawVal !== null && "amount" in rawVal
        ? (rawVal as any).amount
        : rawVal
    );
    return amount >= required ? amount : null;
  } catch {
    return null;
  }
}

function verifyFromTransactionEvents(
  tx: rpc.Api.GetSuccessfulTransactionResponse,
  route: X402RouteConfig,
  required: bigint
): bigint | null {
  const groups = tx.events?.contractEventsXdr ?? [];
  for (const group of groups) {
    for (const ev of group ?? []) {
      try {
        const anyEv = ev as any;
        const contractIdRaw = typeof anyEv.contractId === "function" ? anyEv.contractId() : anyEv.contractId;
        if (!contractIdRaw) continue;
        const evContractId =
          typeof contractIdRaw === "string"
            ? contractIdRaw
            : Address.contract(Buffer.from(contractIdRaw)).toString();
        if (evContractId !== route.asset) continue;

        const body = typeof anyEv.body === "function" ? anyEv.body() : anyEv.body;
        const v0 = typeof body?.v0 === "function" ? body.v0() : body?.value;
        if (!v0) continue;

        const topics = typeof v0.topics === "function" ? v0.topics() : v0.topics;
        const data = typeof v0.data === "function" ? v0.data() : v0.data;
        const paid = extractPaidAmount(topics, data, route.payTo, required);
        if (paid !== null) return paid;
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function verifyPaymentOnChain(
  txHash: string,
  route: X402RouteConfig
): Promise<{ ok: true; ledger: number; paidStroops: bigint } | { ok: false; reason: string }> {
  const tx = await server.getTransaction(txHash);
  if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    return { ok: false, reason: `Transaction status is ${tx.status}, expected SUCCESS` };
  }

  const ledger = tx.ledger;
  if (!ledger) {
    return { ok: false, reason: "Transaction ledger sequence unavailable" };
  }

  const required = BigInt(route.amountStroops);

  // Fast path: inspect parsed contract events attached to the transaction response directly
  const inlinePaid = verifyFromTransactionEvents(tx, route, required);
  if (inlinePaid !== null) {
    return { ok: true, ledger, paidStroops: inlinePaid };
  }

  // Fallback: bounded single-ledger getEvents query (endLedger is exclusive) with recipient topic filter
  const transferTopic = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const payToTopic = new Address(route.payTo).toScVal().toXDR("base64");
  const evRes = await server.getEvents({
    startLedger: ledger,
    endLedger: ledger + 1,
    filters: [
      {
        type: "contract",
        contractIds: [route.asset],
        topics: [[transferTopic, "*", payToTopic, "**"]],
      },
    ],
    limit: 100,
  });

  for (const ev of evRes.events ?? []) {
    if (ev.txHash !== txHash) continue;
    const paid = extractPaidAmount(ev.topic ?? [], ev.value, route.payTo, required);
    if (paid !== null) {
      return { ok: true, ledger, paidStroops: paid };
    }
  }

  return {
    ok: false,
    reason: `No matching transfer event found in tx ${txHash} for asset ${route.asset}, recipient ${route.payTo}, amount >= ${route.amountStroops}`,
  };
}

export function startX402Server(port = 0): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const pathname = (req.url || "").split("?")[0];
      const route = X402_ROUTES[pathname];

      if (!route) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Endpoint not found" }));
        return;
      }

      const txHash = req.headers["x-payment-tx"];
      if (!txHash || typeof txHash !== "string") {
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: 402,
            protocol: "x402-stellar",
            payment: {
              payTo: route.payTo,
              asset: route.asset,
              amountStroops: route.amountStroops,
              description: route.description,
            },
          })
        );
        return;
      }

      if (consumedTxHashes.has(txHash)) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Replay detected: X-Payment-Tx hash was already consumed",
            txHash,
          })
        );
        return;
      }

      try {
        const verification = await verifyPaymentOnChain(txHash, route);
        if (!verification.ok) {
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: verification.reason }));
          return;
        }

        // Another request may have consumed this receipt while RPC was pending.
        if (consumedTxHashes.has(txHash)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Receipt already consumed" }));
          return;
        }
        consumedTxHashes.add(txHash);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            unlocked: true,
            verifiedOnChain: true,
            txHash,
            ledger: verification.ledger,
            paidStroops: verification.paidStroops.toString(),
            data: route.payload,
          })
        );
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });

    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

if (process.argv[1]?.endsWith("x402-server.ts") || process.argv[1]?.endsWith("x402-server.js")) {
  const port = Number(process.env.X402_PORT || 4020);
  startX402Server(port).then(({ baseUrl }) => {
    console.log(`⚡ Aegis402 x402 Verifier Server running at ${baseUrl}`);
  });
}
