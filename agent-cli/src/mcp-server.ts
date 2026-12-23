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
  agentKeypair,
  agentPayMerchant,
  ownerKeypair,
  server,
  tradingKeypair,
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

function formatAgent(a: any) {
  const dailyLimitXlm = Number(a.policy.daily_limit) / 1e7;
  const spentTodayXlm = Number(a.state.spent_today) / 1e7;
  const expiresAt = Number(a.policy.expires_at);
  const now = Math.floor(Date.now() / 1000);

  return {
    label: String(a.policy.label),
    keyHex: Buffer.from(a.key).toString("hex"),
    active: Boolean(a.policy.active),
    expired: expiresAt > 0 && now >= expiresAt,
    expiresAtUnix: expiresAt,
    expiresAtIso: expiresAt > 0 ? new Date(expiresAt * 1000).toISOString() : "never",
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

const TOOLS = [
  {
    name: "get_vault_overview",
    description:
      "Reads live on-chain overview of the AegisAccount v2 Smart Account on Stellar Testnet: XLM balance, global Kill-Switch state, agent count, and cumulative approved volume.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_agents",
    description:
      "Lists all registered AI Agent Session Keys in the vault with their independent caps, remaining daily budgets, rate limits, active status, and expiration timestamps.",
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
    name: "check_token",
    description:
      "Checks on-chain whether a SEP-41 / SAC token contract ID (C...) is permitted by the vault allowlist (e.g., XLM, USDC, EURC).",
    inputSchema: {
      type: "object",
      properties: {
        tokenContractId: { type: "string", description: "Stellar C... token contract ID" },
      },
      required: ["tokenContractId"],
    },
  },
  {
    name: "preflight_payment_check",
    description:
      "Dry-runs all Aegis402 firewall rules before signing: checks Kill-Switch, merchant allowlist, token allowlist, agent expiration, per-tx cap, and daily budget.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: ["research", "trading"], description: "Agent role to check" },
        merchantAddress: { type: "string", description: "Recipient Stellar G... address" },
        amountXlm: { type: "number", description: "Payment amount in XLM" },
        tokenContractId: { type: "string", description: "Optional token C... contract ID (defaults to XLM SAC)" },
      },
      required: ["merchantAddress", "amountXlm"],
    },
  },
  {
    name: "pay_x402_endpoint",
    description:
      "Calls an HTTP 402 (x402) paid API endpoint, settles the invoice on Stellar Testnet using the selected Agent Session Key protected by AegisAccount.__check_auth, and returns the unlocked response or the exact on-chain firewall block reason.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full URL of the x402 API endpoint" },
        agent: {
          type: "string",
          enum: ["research", "trading"],
          description: "Agent Session Key to sign with (default: research)",
        },
      },
      required: ["url"],
    },
  },
];

async function handleToolCall(name: string, args: Record<string, any>) {
  if (name === "get_vault_overview") {
    const [overview, rawBalance] = await Promise.all([
      readContract(AEGIS_CONTRACT_ID, "get_overview"),
      readContract(XLM_SAC_ID, "balance", [new Address(AEGIS_CONTRACT_ID).toScVal()]),
    ]);

    return {
      contractId: AEGIS_CONTRACT_ID,
      version: "2.0.0",
      network: "stellar-testnet",
      paused: Boolean(overview.paused),
      balanceXlm: Number(rawBalance) / 1e7,
      agentCount: Number(overview.agent_count),
      totalApprovedTx: Number(overview.total_approved_tx),
      totalVolumeXlm: Number(overview.total_volume) / 1e7,
    };
  }

  if (name === "list_agents") {
    const rawAgents = await readContract(AEGIS_CONTRACT_ID, "list_agents");
    return {
      contractId: AEGIS_CONTRACT_ID,
      agents: (rawAgents ?? []).map(formatAgent),
    };
  }

  if (name === "check_merchant") {
    const addr = String(args.merchantAddress || "");
    const allowed = await readContract(AEGIS_CONTRACT_ID, "is_merchant_allowed", [
      new Address(addr).toScVal(),
    ]);
    return { merchantAddress: addr, allowed: Boolean(allowed) };
  }

  if (name === "check_token") {
    const token = String(args.tokenContractId || XLM_SAC_ID);
    const allowed = await readContract(AEGIS_CONTRACT_ID, "is_token_allowed", [
      new Address(token).toScVal(),
    ]);
    return { tokenContractId: token, allowed: Boolean(allowed) };
  }

  if (name === "preflight_payment_check") {
    const label = String(args.agent || "research");
    const merchant = String(args.merchantAddress || "");
    const amountXlm = Number(args.amountXlm || 0);
    const token = String(args.tokenContractId || XLM_SAC_ID);

    const [overview, rawAgents, merchantAllowed, tokenAllowed] = await Promise.all([
      readContract(AEGIS_CONTRACT_ID, "get_overview"),
      readContract(AEGIS_CONTRACT_ID, "list_agents"),
      readContract(AEGIS_CONTRACT_ID, "is_merchant_allowed", [new Address(merchant).toScVal()]),
      readContract(AEGIS_CONTRACT_ID, "is_token_allowed", [new Address(token).toScVal()]),
    ]);

    const agents = (rawAgents ?? []).map(formatAgent);
    const agent = agents.find((a: any) => a.label === label);
    const blockers: string[] = [];

    if (overview.paused) blockers.push("VaultPaused (#1): Kill-Switch is active");
    if (!agent) blockers.push(`AgentNotFound (#10): No session key labeled "${label}"`);
    if (agent && !agent.active) blockers.push("AgentRevoked (#11): Agent is revoked");
    if (agent && agent.expired) blockers.push("SessionExpired (#12): Session key expired");
    if (!tokenAllowed) blockers.push("TokenNotAllowed (#13): Token not in allowlist");
    if (!merchantAllowed) blockers.push("MerchantNotAllowed (#4): Merchant not in allowlist");
    if (agent && amountXlm > agent.policy.maxPerTxXlm) {
      blockers.push(`ExceedsTxLimit (#5): ${amountXlm} XLM exceeds ${agent.policy.maxPerTxXlm} XLM cap`);
    }
    if (agent && amountXlm > agent.policy.remainingDailyBudgetXlm) {
      blockers.push(`ExceedsDailyLimit (#6): Exceeds remaining ${agent.policy.remainingDailyBudgetXlm} XLM daily budget`);
    }

    return {
      wouldPass: blockers.length === 0,
      agent: label,
      amountXlm,
      merchant,
      token,
      blockers,
    };
  }

  if (name === "pay_x402_endpoint") {
    const url = String(args.url || "");
    const agentName = String(args.agent || "research");
    const signer = agentName === "trading" && tradingKeypair ? tradingKeypair : agentKeypair;

    const res1 = await fetch(url);
    if (res1.status !== 402) {
      return { status: res1.status, body: await res1.text() };
    }

    const challenge = (await res1.json()) as {
      payment: { payTo: string; amountStroops: string; asset?: string; description: string };
    };
    const { payTo, amountStroops, asset, description } = challenge.payment;

    const payment = await agentPayMerchant(
      payTo,
      BigInt(amountStroops),
      signer,
      asset || XLM_SAC_ID
    );

    const res2 = await fetch(url, {
      headers: { "X-Payment-Tx": payment.hash },
    });
    const unlocked = await res2.json();

    return {
      settled: true,
      agent: agentName,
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
  const payload = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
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
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResponse(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "aegis402-stellar-mcp", version: "2.0.0" },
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

console.error("🛡️ Aegis402 MCP Server v2 ready on stdio (Multi-Agent Stellar Testnet)");
