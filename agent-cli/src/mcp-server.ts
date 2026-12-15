import readline from "readline";
import {
  Address,
  Contract,
  Networks,
  TransactionBuilder,
  rpc,
  scValToNative,
  AEGIS_CONTRACT_ID,
  XLM_SAC_ID,
  agentPayMerchant,
  ownerKeypair,
  server,
} from "./aegis.js";

async function readContract(contractId: string, method: string, args: any[] = []) {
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
    throw new Error(rpc.Api.isSimulationError(sim) ? sim.error : "Empty simulation");
  }
  return scValToNative(sim.result.retval);
}

const TOOLS = [
  {
    name: "get_vault_status",
    description:
      "Reads live on-chain status of the Aegis402 Smart Account on Stellar Testnet: XLM balance, daily budget remaining, per-tx cap, rate limit, and Kill-Switch state.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "check_merchant",
    description:
      "Checks on-chain whether a Stellar merchant address (G...) is allowlisted by the vault Owner.",
    inputSchema: {
      type: "object",
      properties: {
        merchantAddress: { type: "string", description: "Stellar G... public address" },
      },
      required: ["merchantAddress"],
    },
  },
  {
    name: "pay_x402_endpoint",
    description:
      "Calls an HTTP 402 (x402) paid API endpoint, settles the invoice on Stellar Testnet using the Agent Session Key protected by AegisAccount.__check_auth, and returns the unlocked response or the on-chain firewall block reason.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full URL of the x402 API endpoint" },
      },
      required: ["url"],
    },
  },
];

async function handleToolCall(name: string, args: Record<string, any>) {
  if (name === "get_vault_status") {
    const [status, rawBalance] = await Promise.all([
      readContract(AEGIS_CONTRACT_ID, "get_status"),
      readContract(XLM_SAC_ID, "balance", [new Address(AEGIS_CONTRACT_ID).toScVal()]),
    ]);

    const dailyLimitXlm = Number(status.policy.daily_limit) / 1e7;
    const spentTodayXlm = Number(status.state.spent_today) / 1e7;

    return {
      contractId: AEGIS_CONTRACT_ID,
      network: "stellar-testnet",
      paused: Boolean(status.paused),
      balanceXlm: Number(rawBalance) / 1e7,
      policy: {
        maxPerTxXlm: Number(status.policy.max_per_tx) / 1e7,
        dailyLimitXlm,
        remainingDailyBudgetXlm: Math.max(0, dailyLimitXlm - spentTodayXlm),
        maxTxPerMinute: Number(status.policy.max_tx_per_minute),
      },
      state: {
        spentTodayXlm,
        txThisMinute: Number(status.state.tx_this_minute),
      },
    };
  }

  if (name === "check_merchant") {
    const addr = String(args.merchantAddress || "");
    const allowed = await readContract(AEGIS_CONTRACT_ID, "is_merchant_allowed", [
      new Address(addr).toScVal(),
    ]);
    return { merchantAddress: addr, allowed: Boolean(allowed) };
  }

  if (name === "pay_x402_endpoint") {
    const url = String(args.url || "");
    const res1 = await fetch(url);
    if (res1.status !== 402) {
      return { status: res1.status, body: await res1.text() };
    }

    const challenge = (await res1.json()) as {
      payment: { payTo: string; amountStroops: string; description: string };
    };
    const { payTo, amountStroops, description } = challenge.payment;

    const payment = await agentPayMerchant(payTo, BigInt(amountStroops));

    const res2 = await fetch(url, {
      headers: { "X-Payment-Tx": payment.hash },
    });
    const unlocked = await res2.json();

    return {
      settled: true,
      description,
      amountXlm: Number(amountStroops) / 1e7,
      payTo,
      txHash: payment.hash,
      explorerUrl: payment.explorerUrl,
      response: unlocked,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendResponse(id: unknown, result?: unknown, error?: { code: number; message: string }) {
  const payload = error
    ? { jsonrpc: "2.0", id, error }
    : { jsonrpc: "2.0", id, result };
  process.stdout.write(JSON.stringify(payload) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = req;

  // Ignorar notificaciones sin id
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResponse(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "aegis402-stellar-mcp", version: "1.0.0" },
      });
      return;
    }

    if (method === "tools/list") {
      sendResponse(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      try {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        sendResponse(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (err: any) {
        sendResponse(id, {
          content: [{ type: "text", text: JSON.stringify({ blocked: true, error: err.message }, null, 2) }],
          isError: true,
        });
      }
      return;
    }

    sendResponse(id, undefined, { code: -32601, message: `Method not found: ${method}` });
  } catch (err: any) {
    sendResponse(id, undefined, { code: -32000, message: err.message });
  }
});

console.error("🛡️ Aegis402 MCP Server ready on stdio (Stellar Testnet)");
