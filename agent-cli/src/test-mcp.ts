import { spawn } from "child_process";
import readline from "readline";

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
    console.log("✅ [1/4] MCP Initialize OK:", res.result.serverInfo);
    step = 1;
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  } else if (step === 1) {
    console.log(
      "✅ [2/4] MCP Tools v2 descubiertas:",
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
    console.log("✅ [3/4] Vault Overview on-chain:");
    console.log(res.result.content[0].text);
    step = 3;
    send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "list_agents", arguments: {} },
    });
  } else if (step === 3) {
    console.log("✅ [4/4] Flota Multi-Agente on-chain (list_agents):");
    console.log(res.result.content[0].text);
    child.kill();
    process.exit(0);
  }
});

send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
