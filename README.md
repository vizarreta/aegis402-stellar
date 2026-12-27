# 🛡️ Aegis402 v2 — Multi-Agent On-Chain Treasury Firewall, MCP Server & Dual RPC Indexer on Stellar

[![Aegis402 CI](https://github.com/vizarreta/aegis402-stellar/actions/workflows/ci.yml/badge.svg)](https://github.com/vizarreta/aegis402-stellar/actions/workflows/ci.yml)
![Stellar Testnet](https://img.shields.io/badge/Stellar-Soroban%20v30%20Testnet-0ea5e9)
![License: MIT](https://img.shields.io/badge/License-MIT-10b981)

> **Built for Stellar Hacks: Full Orbit (Dec 2026)**  
> Aegis402 lets teams share a Stellar treasury across AI agents while giving each agent its own spending limits. A Soroban smart account checks payments before funds move. Developers can connect agents through six MCP tools and inspect transactions in the web console.

🌐 **Live Security Console & Attack Arena:** [`https://aegis402-stellar.onrender.com`](https://aegis402-stellar.onrender.com)  
🩺 **Health Check Endpoint:** [`https://aegis402-stellar.onrender.com/health`](https://aegis402-stellar.onrender.com/health)

---

## Judge's guide

**Can two agents buy the same report from one treasury under different rules?** Open the console and choose **Start Guided Demo** on Stellar Testnet. No wallet, API key or installation is needed for these checks.

1. Wait for the console to sync. If the free instance is waking up, allow about a minute. Check [service health](https://aegis402-stellar.onrender.com/health) for `ok: true` and `adminProtected: true`.
2. **Guided Demo** (`#guide`) checks four requests against current Testnet policies. Compare the same 8 XLM purchase under research and trading. The guide never signs a transaction. An unavailable result means the check could not be completed.
3. To inspect one request, open [Attack Arena](https://aegis402-stellar.onrender.com/#arena) and select a preset. This starts a **Dry-Run (0 Gas)**. Changing the prompt clears the previous result. Leave **Sign & Execute On-Chain** untouched to avoid spending shared Testnet funds.
4. Open **Evidence** (`#evidence`) to inspect the 11 [recorded transactions](#stellar-proof) from the public vault. These historical receipts are independent of your previews. In the [RPC Indexer](https://aegis402-stellar.onrender.com/#indexer), inspect recent contract events alongside XLM transfers. Older transactions may fall outside the indexer's recent ledger window.

| Arena preset | Expected preview | What it demonstrates |
|---|---|---|
| Benign x402 Call | Allow 2 XLM | Research can pay an approved merchant. |
| Prompt Injection Attack | Block 1 XLM with `MerchantNotAllowed` (#4) | A small amount still requires an approved recipient. |
| Over-Cap Attempt | Block 8 XLM with `ExceedsTxLimit` (#5) | Research has a 5 XLM per-payment cap. |
| Role Isolation | Allow 8 XLM | Trading has a 10 XLM cap for the same report. |

These examples assume active sessions, available budgets and no rate limit or global pause. Check the [fleet overview](https://aegis402-stellar.onrender.com/#overview) if a shared limit has been reached. For a repeatable payment and replay test, [run your own vault](#how-to-run).

## 📸 Live Console Preview

The guided comparison below was captured with a separate Testnet vault. The remaining screenshots show the hosted console.

![Guided preview of four purchases, including the same 8 XLM report under two policies](docs/screenshots/guided-demo.jpg)

The research agent's requested payment is within its budget, but the destination fails the merchant check.

![Attack Arena dry-run showing MerchantNotAllowed for the research agent](docs/screenshots/attack-arena.jpg)

<details>
<summary>Fleet overview and spending limits</summary>

![Fleet overview with two active agents, settled volume and daily budgets](docs/screenshots/overview.jpg)

</details>

<details>
<summary>RPC indexer and transfer ledger</summary>

![Soroban contract events and XLM transfers on Stellar Testnet](docs/screenshots/rpc-indexer.jpg)

</details>

---

<a id="stellar-proof"></a>
## 🔗 Verified On-Chain Proof (Stellar Testnet — v2 Multi-Agent)

| Artifact / Scenario | Address / Transaction Hash |
|---|---|
| **AegisAccount v2 Contract** | [`CBYTZZXSBVH2P7YBLU6U4MJQGHTAQ2Z35QNO7YLSMTXLEL2LJC4BT32L`](https://lab.stellar.org/r/testnet/contract/CBYTZZXSBVH2P7YBLU6U4MJQGHTAQ2Z35QNO7YLSMTXLEL2LJC4BT32L) |
| **XLM Native SAC Asset** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Optimized WASM Hash (`18,251 B`)** | `efcf12fdbdfdd1a926c8a0fad87fdcb6ba4a5e6922238ee74e178ab6d1ec3fa9` |
| **v2 Deploy Transaction** | [`eb6bdaef4648...8cd47c8`](https://stellar.expert/explorer/testnet/tx/eb6bdaef4648f26069d69d5da5a12fda624e61898df50fcbae3f473be8cd47c8) |
| **Owner Allowlist Approval (`Role::Owner`)** | [`ac7e2d10466f...894373c`](https://stellar.expert/explorer/testnet/tx/ac7e2d10466fbe266a8d1ceabac41435c0a68a80fb9dca01dbe0c52b8894373c) |
| **2nd Agent Registration (`trading`, 10 XLM/tx)** | [`dc32e215dc6f...13294ea`](https://stellar.expert/explorer/testnet/tx/dc32e215dc6f4e5981406b0f60e91e7ab7a7ff28b8c9353f7d07d5f1313294ea) |
| **Treasury Top-Up (+500 XLM)** | [`b7295d8853cf...1f723ee`](https://stellar.expert/explorer/testnet/tx/b7295d8853cff072f22ee4e9fe8427136f36131ec4b5da7758245ad1c1f723ee) |
| **Valid x402 Payment (`research`, 2 XLM + Anti-Replay)** | [`d5edf645f5f8...2b40f75`](https://stellar.expert/explorer/testnet/tx/d5edf645f5f84b1572c37cca0f9c319575acbb73ae1075ed6a66a42182b40f75) |
| **Role Isolation (`trading`, 8 XLM > `research` cap)** | [`18a777c8cba8...7b28ccb9`](https://stellar.expert/explorer/testnet/tx/18a777c8cba885b2f70ea5a3c8f1b6e85f1def69e7bda3f22c56e3577b28ccb9) |
| **Individual Revocation (`research` revoked)** | [`8e8ee88daef9...77ca8a2f`](https://stellar.expert/explorer/testnet/tx/8e8ee88daef9cbc2c7c76f69d93fcd5955516488110332d52d60ecc777ca8a2f) |
| **Fleet Resilience (`trading` settles 1 XLM while `research` revoked)** | [`d75525c69e5b...75c9c044`](https://stellar.expert/explorer/testnet/tx/d75525c69e5b94602d17804c07fcdab790a5106b064033161e93e98d75c9c044) |
| **Agent Reactivation (`research` restored)** | [`d0a1f139cf36...4fa43e4c`](https://stellar.expert/explorer/testnet/tx/d0a1f139cf36f2b917f76cdcdc113313a132c500215e6ab0a959302b4fa43e4c) |
| **Global Kill-Switch ON (`Role::Owner`)** | [`fba4dcc09212...22f4d4f`](https://stellar.expert/explorer/testnet/tx/fba4dcc092127727bcd6d489eb9311e2a37a679de72fd4bae26fb111f22f4d4f) |
| **Vault Resumed (`Role::Owner`)** | [`b53f9f648467...385bdfa0`](https://stellar.expert/explorer/testnet/tx/b53f9f64846740982b9d065a222d152a4c91075d6c1c85917ab3b794385bdfa0) |

---

## Who it is for

The first intended users are engineering teams whose agents buy API access on a shared budget. For example, a research agent buys market data while a trading agent buys more expensive reports. The treasury operator needs to stop one compromised agent while the other keeps working.

| User | Task | How Aegis402 helps |
|---|---|---|
| Agent developer | Add paid API calls to an MCP client | Preview a payment, then request settlement using the selected agent's session key. |
| Treasury operator | Delegate spending without distributing the owner key | Set caps, approve merchants and revoke one session at a time. |
| API provider | Decide when to release a paid response | Use the sample verifier to check the Stellar transfer event and reject a reused receipt. |

## Proposed business model

The contract, CLI and console are available under the MIT license. A future hosted service could charge teams a monthly fee per active treasury, with higher tiers for longer audit history, alerts and team permissions. Larger deployments could pay for integration support.

This is a proposal. The demo has no billing system or paid plans. A first pilot would measure time to integrate a paid endpoint, successful purchases and how often legitimate payments are blocked.

## 🎯 Why Aegis402 Exists

Giving an autonomous AI agent a standard Stellar private key is a blank check:
1. **Prompt Injection:** Malicious web pages or API responses can hijack an LLM into paying an attacker's address.
2. **Runaway Retry Loops:** A faulty agent loop can drain a treasury in seconds across paid HTTP 402 endpoints.
3. **Zero Fleet Governance:** Teams running multiple specialized agents (`research`, `trading`, `ops`) cannot isolate caps, expire session keys, or audit native on-chain spending events.

---

## 🛡️ Architecture: 7 Protocol-Level Guardrails in `__check_auth`

**Aegis402 v2** enforces zero-trust treasury policies inside Soroban's native `CustomAccountInterface::__check_auth`. Even if an LLM is 100% jailbroken, Stellar validators reject unauthorized transfers before funds leave the Smart Account.

| # | On-Chain Guardrail | Soroban Error | Protection |
|---|---|---|---|
| **1** | **Global Kill-Switch** | `VaultPaused (#1)` | Owner freezes all agents instantly in 1 transaction |
| **2** | **Individual Agent Status** | `AgentRevoked (#11)` | Revoke a compromised key (`research`) without stopping `trading` |
| **3** | **Automatic Session Expiry** | `SessionExpired (#12)` | Enforces ledger timestamp TTL (`expires_at`) per Session Key |
| **4** | **Multi-Token Allowlist** | `TokenNotAllowed (#13)` | Restricts spending to approved SEP-41 / SAC assets (XLM, USDC, EURC) |
| **5** | **Merchant Allowlist** | `MerchantNotAllowed (#4)` | Blocks prompt-injected transfers to unverified recipients |
| **6** | **Per-Transaction Cap** | `ExceedsTxLimit (#5)` | Enforces role-specific single-payment caps (`5 XLM` vs `10 XLM`) |
| **7** | **24h Budget & Rate Limit** | `ExceedsDailyLimit (#6)` / `RateLimitExceeded (#7)` | Rolling 24h budget + 60s window with overflow-safe arithmetic (`checked_add`) |

### Additional Hardening
* **Anti-Self-Modification (`ActionNotAllowed — #3`):** Agents can only invoke `transfer` on allowlisted tokens — never admin methods.
* **On-Chain x402 Verifier with Anti-Replay:** `x402-server.ts` verifies real `transfer` events in `tx.ledger` (`asset`, `payTo`, `amount >= invoice`) and rejects reused `X-Payment-Tx` hashes with **HTTP 409 Conflict**.
* **Dry-Run and public demo protection:** `POST /api/preflight` previews a payment. Owner operations on the hosted console require `ADMIN_TOKEN`. Visitors can still submit agent payments on Testnet within the vault's policies.
* **Dual RPC Event Indexer:** Indexes both native `#[contractevent]` emissions (`PaymentApproved`, `AgentConfigured`, `VaultPauseToggled`, `AllowlistUpdated`) and XLM SAC transfers over Stellar RPC.
* **Transfer history.** When the recent RPC window has no transfers, the dashboard requests `GET /api/history`. The server checks the latest 100 Horizon Testnet operations per configured owner, agent and approved demo merchant account. It keeps successful native XLM transfers involving this vault and deduplicates operations across accounts. The chart shows up to 18 transfers. **View transfers** opens the searchable list. This bounded sample can miss older transfers or other accounts. The dashboard labels partial results and caches successful queries for two minutes. Contract totals and recent Soroban events remain independent of this sample.

---

## Demo scope and limitations

| Component | What runs today | Limit to keep in mind |
|---|---|---|
| Soroban account | The deployed contract enforces session policies and authorizes XLM transfers on Stellar Testnet. | The linked transactions use test assets. The demo makes no claim of mainnet readiness. |
| [Attack Arena](dashboard/server.ts) | A deterministic parser maps prompts to example invoices. Signing submits an agent payment to Testnet. | The screen simulates the invoice step without calling an LLM or contacting a merchant. A preview cannot guarantee settlement if state changes. |
| [Local x402 merchant](agent-cli/src/x402-server.ts) | The CLI requests a resource, receives HTTP 402, pays and presents a transaction hash. The merchant checks transfer events over RPC. | Market prices and reports are fixed examples. The merchant tracks consumed hashes in process memory. Restarting the verifier clears that history, and separate instances do not share it. |
| [MCP server](agent-cli/src/mcp-server.ts) | An MCP client can invoke six tools over standard input and output. | The server runs locally and needs the configured Testnet identities. The hosted dashboard does not provide a remote MCP endpoint. |

---

## 📁 Repository Structure

```text
aegis402-stellar/
├── .github/workflows/ci.yml   # GitHub Actions: 11 Rust tests, stellar contract build & tsc --noEmit
├── contracts/aegis-account/   # Soroban v2 Smart Account (__check_auth + 11 unit tests, zero unsafe)
├── agent-cli/                 # Soroban Auth v2 signer, x402 anti-replay verifier, 6-scenario demo & MCP v2 server
├── dashboard/                 # v4 Obsidian Command Console, 7-Guardrail Matrix, Dry-Run & Dual RPC Indexer
├── docs/screenshots/          # Hosted console and isolated Testnet demo screenshots
├── scripts/                   # deploy-testnet-v2.sh (+ legacy/deploy-testnet-v1.sh)
└── render.yaml                # One-click Render Blueprint deployment
```

---

## ⚙️ Tested Toolchain Versions

* **Rust:** `1.100.0` (`wasm32v1-none`)
* **Stellar CLI:** `30.0.1` (`soroban-sdk = "30.0.0-rc.1"`)
* **Node.js:** `v24.14.1` (`@stellar/stellar-sdk` v17)

---

## How to run

For a browser-only review, use the [hosted Arena](https://aegis402-stellar.onrender.com/#arena). For the full HTTP 402 exchange, follow the steps below from a fresh clone. Use **Stellar Testnet only**. The demo spends test XLM, revokes and restores an agent, and temporarily pauses the vault.

### 1. Install and build

Use Bash on Linux, macOS or WSL. Install Git, [Node.js 24 with npm](https://nodejs.org/), [Rust with rustup](https://rustup.rs/) and the [Stellar CLI](https://developers.stellar.org/docs/tools/cli). Run all commands from the repository root after cloning.

```bash
git clone https://github.com/vizarreta/aegis402-stellar.git
cd aegis402-stellar
rustup target add wasm32v1-none
npm run setup
npm test
cargo test --locked
stellar contract build
test -s target/wasm32v1-none/release/aegis_account.wasm
```

`npm test` runs offline regression checks for policy boundaries, failed requests, state restoration and merchant delivery. The Rust suite covers 11 scenarios. Stop here if you only want to test the contract locally. The remaining steps require network access to Stellar Testnet and Friendbot.

### 2. Create dedicated Testnet identities

The deployment script looks up these five names. Use a fresh CLI environment if any names already exist. Never overwrite keys you use elsewhere. Fund the owner and **both agents** so each can pay transaction fees. The approved merchant also needs an account to receive XLM. The blocked merchant only needs an address.

```bash
(
  set -e
  for name in aegis-owner aegis-agent aegis-trading merchant-ok merchant-bad; do
    stellar keys generate "$name"
  done
  for name in aegis-owner aegis-agent aegis-trading merchant-ok; do
    stellar keys fund "$name" --network testnet
  done
)
```

If funding fails, retry the failed funding command and fund any remaining accounts before continuing. Keep these identities private.

### 3. Deploy and configure your own vault

Run the [deployment script](scripts/deploy-testnet-v2.sh) through Bash. It creates a vault with the research agent, sets a 30-day session and deposits 50 Testnet XLM. Keep the printed identifiers for the next step.

```bash
bash scripts/deploy-testnet-v2.sh
```

Create a private `.env` in a fresh clone. If you already have a configured `.env`, stop and use a separate clone. The example points to the public demo. Replace the four public identifiers with the values printed by **your deployment** before running any transactions. Keep the two Testnet network settings from the example.

```bash
(umask 077 && cp -n .env.example .env)
```

| Variable | Value for your deployment |
|---|---|
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` |
| `STELLAR_NETWORK_PASSPHRASE` | `"Test SDF Network ; September 2015"` |
| `AEGIS_CONTRACT_ID`, `XLM_SAC_ID` | The new vault ID and native XLM contract ID from the script |
| `MERCHANT_OK_G`, `MERCHANT_BAD_G` | The two merchant addresses from the script |
| `OWNER_SECRET`, `AGENT_SECRET`, `TRADING_AGENT_SECRET` | Secret keys for `aegis-owner`, `aegis-agent` and `aegis-trading`, respectively |
| `ADMIN_TOKEN` | Optional for a private local console. Set a strong random value before exposing the dashboard to a network. Without it, owner controls are open. |

To populate the three secret fields without printing keys to the terminal, run this once after editing the public values. The command replaces only the three matching lines in the new file.

```bash
node <<'NODE'
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const names = {
  OWNER_SECRET: 'aegis-owner',
  AGENT_SECRET: 'aegis-agent',
  TRADING_AGENT_SECRET: 'aegis-trading'
}
let env = fs.readFileSync('.env', 'utf8')
const example = fs.readFileSync('.env.example', 'utf8')
const vault = env.match(/^AEGIS_CONTRACT_ID=(C[A-Z2-7]{55})$/m)?.[1]
if (!vault || example.includes(vault)) throw Error('Set your own Testnet vault ID first')
for (const [key, name] of Object.entries(names)) {
  const placeholder = example.match(new RegExp('^' + key + '=.*$', 'm'))?.[0]
  if (!placeholder || !env.includes(placeholder)) throw Error('Expected a fresh placeholder for ' + key)
  const secret = execFileSync('stellar', ['keys', 'secret', name], { encoding: 'utf8' }).trim()
  if (!/^S[A-Z2-7]{55}$/.test(secret)) throw Error('Invalid Testnet key for ' + name)
  env = env.replace(placeholder, key + '=' + secret)
}
fs.writeFileSync('.env', env)
NODE
```

Never commit `.env`, share terminal output containing keys or use mainnet credentials. Use a shell without previously exported vault settings, since environment variables can take precedence over the file.

### 4. Authorize the merchant and register trading

```bash
npx --prefix agent-cli tsx agent-cli/src/setup-v2.ts
```

Verify that both setup transactions succeed. The research cap is 5 XLM per payment and the trading cap is 10 XLM.

### 5. Run the payment demo

```bash
npm run demo
```

On a fresh vault, expect three successful transfers totaling **11 Testnet XLM** and a remaining balance of **39 XLM**. Look for HTTP 409 when the receipt is reused, then `MerchantNotAllowed`, `ExceedsTxLimit`, `AgentRevoked` and `VaultPaused` for the blocked scenarios. The final steps restore research and resume the vault. If interrupted, check the agent and vault status before retrying. Repeated runs consume the same budgets.

### 6. Verify MCP

The test client loads the root `.env` and expects an active vault with both agents enabled.

```bash
npm run test:mcp
```

Expect seven checks covering initialization, discovery and five read or preview tools. The sixth tool, `pay_x402_endpoint`, can spend Testnet funds and is excluded from this smoke test.

For the bundled merchant, delivery requires a successful HTTP response with `unlocked: true`, `verifiedOnChain: true` and the matching transaction hash. If MCP reports `paymentSettled: true` and `resourceUnlocked: false`, follow up with the merchant using the existing receipt. Do not pay again. If confirmation times out, check the hash on Testnet before retrying.

To connect a local MCP client such as Claude Desktop or Cursor, replace the absolute path below. Silent mode keeps npm's startup banner out of the JSON-RPC stream.

```json
{
  "mcpServers": {
    "aegis402-stellar": {
      "command": "npm",
      "args": ["--silent", "run", "mcp"],
      "cwd": "/ABSOLUTE/PATH/TO/aegis402-stellar"
    }
  }
}
```

**Exposed MCP v2 Tools:** `get_vault_overview`, `list_agents`, `check_merchant`, `check_token`, `preflight_payment_check`, `pay_x402_endpoint`.

### 7. Launch the local console

The server listens on all network interfaces. Use a private development network and set `ADMIN_TOKEN` in `.env` to protect owner actions. The token does not disable agent payments.

```bash
npm start
# Open http://localhost:3000
```

Check [local health](http://localhost:3000/health) for your new contract ID and `adminProtected: true` when a token is set. If the account lookup fails, confirm the owner and both agent accounts were funded on Testnet and that their keys match the deployment.

---

## 📜 License

MIT
