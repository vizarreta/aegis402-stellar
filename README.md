# 🛡️ Aegis402 v2 — Multi-Agent On-Chain Treasury Firewall, MCP Server & Dual RPC Indexer on Stellar

[![Aegis402 CI](https://github.com/vizarreta/aegis402-stellar/actions/workflows/ci.yml/badge.svg)](https://github.com/vizarreta/aegis402-stellar/actions/workflows/ci.yml)
![Stellar Testnet](https://img.shields.io/badge/Stellar-Soroban%20v30%20Testnet-0ea5e9)
![License: MIT](https://img.shields.io/badge/License-MIT-10b981)

> **Built for Stellar Hacks: Full Orbit (Dec 2026)**  
> Protocol-level spending controls for autonomous AI agents paying over **HTTP 402 (x402 / MPP)** using a native Soroban Smart Account (`CustomAccountInterface::__check_auth`), an **MCP v2 Server (6 tools)**, an **On-Chain x402 Anti-Replay Verifier**, and a **Live Institutional Security Console**.

🌐 **Live Security Console & Attack Arena:** [`https://aegis402-stellar.onrender.com`](https://aegis402-stellar.onrender.com)  
🩺 **Health Check Endpoint:** [`https://aegis402-stellar.onrender.com/health`](https://aegis402-stellar.onrender.com/health)

---

## 📸 Live Console Preview

Try the [Attack Arena](https://aegis402-stellar.onrender.com/#arena) on Stellar Testnet. Select **Prompt Injection Attack** to preview a blocked payment without signing a transaction. The recipient is outside the merchant allowlist, even though the amount is within the agent's spending limit.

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
* **Instant Dry-Run (0 Gas) + Public Demo Protection:** Judges can run unlimited zero-gas guardrail evaluations (`POST /api/preflight`) or live Testnet transactions in *Attack Arena*, while Owner mutations on the public deployment are gated behind `ADMIN_TOKEN`.
* **Dual RPC Event Indexer:** Indexes both native `#[contractevent]` emissions (`PaymentApproved`, `AgentConfigured`, `VaultPauseToggled`, `AllowlistUpdated`) and XLM SAC transfers over Stellar RPC.

---

## 🔍 Transparency Note (On-Chain vs. Demo Mock)

* **100% On-Chain (Stellar Testnet):** `AegisAccount v2` Rust/Soroban contract, Ed25519 `__check_auth` validation, multi-agent fleet policies, merchant & token allowlists, Global Kill-Switch, XLM SAC transfers, and Dual Stellar RPC `getEvents` indexing.
* **Local Mock for x402 API Endpoints:** In `npm run demo` and the *Attack Arena*, the paid HTTP 402 routes (`/api/market-feed`, `/api/malicious-drop`, `/api/expensive-report`, `/api/micro-ping`) simulate paid APIs while cryptographically verifying real Stellar Testnet settlement events over RPC.
* **Deterministic Prompt Parser in Attack Arena:** *Attack Arena* translates free-text prompts into HTTP 402 invoices using a deterministic rule-based parser (not an external LLM API), ensuring reproducible security testing for judges with zero third-party API key dependencies. Real LLMs connect directly via the **MCP v2 Server** (`npm run mcp`).

---

## 📁 Repository Structure

```text
aegis402-stellar/
├── .github/workflows/ci.yml   # GitHub Actions: 11 Rust tests, stellar contract build & tsc --noEmit
├── contracts/aegis-account/   # Soroban v2 Smart Account (__check_auth + 11 unit tests, zero unsafe)
├── agent-cli/                 # Soroban Auth v2 signer, x402 anti-replay verifier, 6-scenario demo & MCP v2 server
├── dashboard/                 # v4 Obsidian Command Console, 7-Guardrail Matrix, Dry-Run & Dual RPC Indexer
├── docs/screenshots/          # Live production console screenshots
├── scripts/                   # deploy-testnet-v2.sh (+ legacy/deploy-testnet-v1.sh)
└── render.yaml                # One-click Render Blueprint deployment
```

---

## ⚙️ Tested Toolchain Versions

* **Rust:** `1.100.0` (`wasm32v1-none`)
* **Stellar CLI:** `30.0.1` (`soroban-sdk = "30.0.0-rc.1"`)
* **Node.js:** `v24.14.1` (`@stellar/stellar-sdk` v17)

---

## 🚀 Quickstart (Verify in 2 Minutes)

### 1. Run Smart Contract Unit Tests (11 Security Scenarios) & Build WASM

```bash
cargo test
stellar contract build
```

### 2. Install Dependencies & Configure Environment

```bash
npm run setup
cp .env.example .env
# Populate OWNER_SECRET, AGENT_SECRET, and TRADING_AGENT_SECRET
# (or run ./scripts/deploy-testnet-v2.sh to deploy your own multi-agent vault)
```

### 3. Run the 6-Scenario Live Multi-Agent Testnet Demo (+ HTTP 409 Anti-Replay)

```bash
npm run demo
```

### 4. Verify the MCP v2 Server (JSON-RPC 2.0 over `stdio` — 6 Tools)

```bash
npm run test:mcp
```

Connect to **Claude Desktop** or **Cursor** (`mcpServers`):

```json
{
  "mcpServers": {
    "aegis402-stellar": {
      "command": "npm",
      "args": ["run", "mcp"],
      "cwd": "/ABSOLUTE/PATH/TO/aegis402-stellar"
    }
  }
}
```

**Exposed MCP v2 Tools:** `get_vault_overview`, `list_agents`, `check_merchant`, `check_token`, `preflight_payment_check`, `pay_x402_endpoint`.

### 5. Launch the Security Console v4 Locally

```bash
npm start
# Open http://localhost:3000
```

---

## 📜 License

MIT
