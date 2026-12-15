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
    console.log("✅ [1/3] MCP Initialize OK:", res.result.serverInfo);
    step = 1;
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  } else if (step === 1) {
    console.log(
      "✅ [2/3] MCP Tools descubiertas:",
      res.result.tools.map((t: any) => t.name).join(", ")
    );
    step = 2;
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_vault_status", arguments: {} },
    });
  } else if (step === 2) {
    console.log("✅ [3/3] Respuesta on-chain vía MCP (get_vault_status):");
    console.log(res.result.content[0].text);
    child.kill();
    process.exit(0);
  }
});

send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
