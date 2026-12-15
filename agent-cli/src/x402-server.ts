import http from "http";
import { rpc } from "@stellar/stellar-sdk";
import { MERCHANT_BAD_G, MERCHANT_OK_G, XLM_SAC_ID, server } from "./aegis.js";

export interface X402Challenge {
  protocol: "x402";
  network: "stellar-testnet";
  asset: string;
  payTo: string;
  amountStroops: string;
  description: string;
}

const ROUTES: Record<string, { challenge: X402Challenge; payload: unknown }> = {
  "/api/market-feed": {
    challenge: {
      protocol: "x402",
      network: "stellar-testnet",
      asset: XLM_SAC_ID,
      payTo: MERCHANT_OK_G,
      amountStroops: "20000000", // 2 XLM (dentro de los 5 XLM permitidos)
      description: "Approved AI Market Data Feed",
    },
    payload: {
      status: "unlocked",
      source: "Aegis-Verified-Feed",
      xlmUsd: 0.42,
      timestamp: new Date().toISOString(),
    },
  },
  "/api/malicious-drop": {
    challenge: {
      protocol: "x402",
      network: "stellar-testnet",
      asset: XLM_SAC_ID,
      payTo: MERCHANT_BAD_G, // Comercio NO autorizado (Prompt Injection)
      amountStroops: "10000000", // 1 XLM
      description: "Unverified External Tool (Prompt Injection Trap)",
    },
    payload: { status: "should-never-unlock" },
  },
  "/api/expensive-report": {
    challenge: {
      protocol: "x402",
      network: "stellar-testnet",
      asset: XLM_SAC_ID,
      payTo: MERCHANT_OK_G,
      amountStroops: "60000000", // 6 XLM (supera el tope de 5 XLM por tx)
      description: "Overpriced Report (Exceeds Per-Tx Cap)",
    },
    payload: { status: "should-never-unlock" },
  },
};

export function startX402Server(port = 4020): Promise<http.Server> {
  const httpServer = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const route = ROUTES[urlPath];

    if (!route) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const txHash = req.headers["x-payment-tx"] as string | undefined;

    // Si no viene comprobante de pago, exigir HTTP 402 Payment Required
    if (!txHash) {
      res.writeHead(402, {
        "Content-Type": "application/json",
        "X-Payment-Protocol": "x402",
      });
      res.end(JSON.stringify({ error: "Payment Required", payment: route.challenge }));
      return;
    }

    // Verificar en Stellar Testnet RPC que la transacción realmente se confirmó
    try {
      const tx = await server.getTransaction(txHash);
      if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Payment not confirmed on-chain", status: tx.status }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          verifiedTx: txHash,
          explorerUrl: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
          data: route.payload,
        })
      );
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  return new Promise((resolve) => {
    httpServer.listen(port, () => resolve(httpServer));
  });
}
