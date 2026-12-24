import http from "http";
import {
  MERCHANT_BAD_G,
  MERCHANT_OK_G,
  XLM_SAC_ID,
  rpc,
  scValToNative,
  server,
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

  const evRes = await server.getEvents({
    startLedger: ledger,
    filters: [{ type: "contract", contractIds: [route.asset] }],
    limit: 100,
  });

  const required = BigInt(route.amountStroops);
  for (const ev of evRes.events ?? []) {
    if (ev.txHash !== txHash) continue;

    const topics = (ev.topic ?? []).map((t: any) => {
      try {
        return scValToNative(t);
      } catch {
        return "";
      }
    });

    if (String(topics[0]) !== "transfer") continue;
    const to = String(topics[2] || "");
    if (to !== route.payTo) continue;

    try {
      const rawVal = scValToNative(ev.value);
      const amount = BigInt(
        typeof rawVal === "object" && rawVal !== null && "amount" in rawVal
          ? (rawVal as any).amount
          : rawVal
      );
      if (amount >= required) {
        return { ok: true, ledger, paidStroops: amount };
      }
    } catch {
      continue;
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
