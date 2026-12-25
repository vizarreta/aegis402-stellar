import { spawn } from "child_process";
import readline from "readline";

const MERCHANT_OK =
  process.env.MERCHANT_OK_G || "GAO32B5ZIZZTXA2FPEDSNRQGNOSJDJ27ZN7W2O3UBDD5ENU2IM2EKMSB";
const MERCHANT_BAD =
  process.env.MERCHANT_BAD_G || "GASGTUDB4D6DHITEZZTITTZICNVC6EWS7OHGTEU7SUBJGWUEIFY2KJ3R";
const XLM_SAC =
  process.env.XLM_SAC_ID || "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const child = spawn("npx --prefix agent-cli tsx agent-cli/src/mcp-server.ts", {
  shell: true,
  stdio: ["pipe", "pipe", "inherit"],
});

const rl = readline.createInterface({ input: child.stdout });
let step = 0;

function send(msg: object) {
  child.stdin.write(JSON.stringify(msg) + "\n");
}

rl.on("line", (line) => {
  const res = JSON.parse(line);
  if (step === 0) {
    console.log("✅ [1/7] MCP Initialize OK:", res.result.serverInfo);
    step = 1;
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  } else if (step === 1) {
    console.log(
      "✅ [2/7] MCP Tools v2 discovered:",
      res.result.tools.map((t: any) => t.name).join(", ")
    );
    step = 2;
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_vault_overview", arguments: {} },
    });
  } else if (step === 2) {
    console.log("✅ [3/7] get_vault_overview:");
    console.log(res.result.content[0].text);
    step = 3;
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "list_agents", arguments: {} },
    });
  } else if (step === 3) {
    console.log("✅ [4/7] list_agents:");
    console.log(res.result.content[0].text);
    step = 4;
    send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "check_merchant", arguments: { merchantAddress: MERCHANT_OK } },
    });
  } else if (step === 4) {
    console.log("✅ [5/7] check_merchant (allowlisted):");
    console.log(res.result.content[0].text);
    step = 5;
    send({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "check_token", arguments: { tokenContractId: XLM_SAC } },
    });
  } else if (step === 5) {
    console.log("✅ [6/7] check_token (XLM SAC):");
    console.log(res.result.content[0].text);
    step = 6;
    send({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "preflight_payment_check",
        arguments: {
          agent: "research",
          merchantAddress: MERCHANT_BAD,
          amountXlm: 1,
          tokenContractId: XLM_SAC,
        },
      },
    });
  } else if (step === 6) {
    console.log("✅ [7/7] preflight_payment_check (prompt injection dry-run):");
    console.log(res.result.content[0].text);
    child.kill();
    process.exit(0);
  }
});

send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
