import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import dotenv from "dotenv";

dotenv.config({ quiet: true });
const { MERCHANT_OK_G, MERCHANT_BAD_G, XLM_SAC_ID, AEGIS_CONTRACT_ID } = process.env;

async function main() {
  assert(MERCHANT_OK_G && MERCHANT_BAD_G && XLM_SAC_ID && AEGIS_CONTRACT_ID, "Configure the vault and merchants in .env");
  const child = spawn(process.execPath, ["--require", require.resolve("tsx/cjs"), "agent-cli/src/mcp-server.ts"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: object = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const timer = setTimeout(() => child.kill(), 45000);
    try {
      const line = await lines.next();
      assert(!line.done, `MCP stopped or timed out on request ${id}`);
      const msg = JSON.parse(line.value);
      assert.equal(msg.jsonrpc, "2.0");
      assert.equal(msg.id, id);
      assert(!msg.error && msg.result && !msg.result.isError, `MCP request ${id} failed: ${line.value}`);
      return msg.result;
    } finally {
      clearTimeout(timer);
    }
  }
  async function call(name: string, args = {}) {
    const result = await request("tools/call", { name, arguments: args });
    return JSON.parse(result.content[0].text);
  }
  try {
    const init = await request("initialize");
    assert.equal(init.serverInfo.name, "aegis402-stellar-mcp");
    const names = (await request("tools/list")).tools.map((v: { name: string }) => v.name);
    assert.deepEqual(names.sort(), ["check_merchant", "check_token", "get_vault_overview", "list_agents", "pay_x402_endpoint", "preflight_payment_check"]);
    const vault = await call("get_vault_overview");
    assert.equal(vault.contractId, AEGIS_CONTRACT_ID);
    assert.equal(vault.network, "stellar-testnet");
    assert.equal(vault.paused, false, "Expected an active demo vault");
    assert(Number.isFinite(vault.balanceXlm) && vault.balanceXlm >= 0);
    const fleet = await call("list_agents");
    assert.equal(fleet.contractId, vault.contractId);
    assert.equal(fleet.agents.length, vault.agentCount);
    for (const label of ["research", "trading"]) {
      assert(fleet.agents.some((a: any) => a.label === label && a.active === true && a.expired === false), label + " must be active");
    }
    const merchant = await call("check_merchant", { merchantAddress: MERCHANT_OK_G });
    assert.deepEqual(merchant, { merchantAddress: MERCHANT_OK_G, allowed: true });
    const token = await call("check_token", { tokenContractId: XLM_SAC_ID });
    assert.deepEqual(token, { tokenContractId: XLM_SAC_ID, allowed: true });
    const preview = await call("preflight_payment_check", { agent: "research", merchantAddress: MERCHANT_BAD_G, amountXlm: 1, tokenContractId: XLM_SAC_ID });
    assert.equal(preview.wouldPass, false);
    assert(preview.blockers.some((reason: string) => reason.includes("MerchantNotAllowed (#4)")));
    console.log("7/7 MCP checks passed", { tools: names, contractId: vault.contractId, balance: vault.balanceXlm, blockers: preview.blockers });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
