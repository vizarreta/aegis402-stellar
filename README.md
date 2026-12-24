# 🛡️ Aegis402 v2 — Multi-Agent On-Chain Treasury Firewall, MCP Server & Dual RPC Indexer on Stellar

> **Built for Stellar Hacks: Full Orbit (Dec 2026)**  
> Protocol-level spending controls for autonomous AI agents paying over **HTTP 402 (x402 / MPP)** using a native Soroban Smart Account (`CustomAccountInterface::__check_auth`), an **MCP v2 Server (6 tools)**, and a **Live Institutional Security Console**.

🌐 **Live Security Console & Attack Arena:** [`https://aegis402-stellar.onrender.com`](https://aegis402-stellar.onrender.com)  
🩺 **Health Check Endpoint:** [`https://aegis402-stellar.onrender.com/health`](https://aegis402-stellar.onrender.com/health)

---

## 🔗 Verified On-Chain Proof (Stellar Testnet — v2 Multi-Agent)

| Artifact | Address / Hash |
|---|---|
| **AegisAccount v2 Contract** | [`CBYTZZXSBVH2P7YBLU6U4MJQGHTAQ2Z35QNO7YLSMTXLEL2LJC4BT32L`](https://lab.stellar.org/r/testnet/contract/CBYTZZXSBVH2P7YBLU6U4MJQGHTAQ2Z35QNO7YLSMTXLEL2LJC4BT32L) |
| **XLM Native SAC Asset** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Optimized WASM Hash (`18,251 B`)** | `efcf12fdbdfdd1a926c8a0fad87fdcb6ba4a5e6922238ee74e178ab6d1ec3fa9` |
| **v2 Deploy Transaction** | [`eb6bdaef4648...8cd47c8`](https://stellar.expert/explorer/testnet/tx/eb6bdaef4648f26069d69d5da5a12fda624e61898df50fcbae3f473be8cd47c8) |
| **Initial Vault Funding (50 XLM)** | [`bf88b22a1d82...4dbe25e`](https://stellar.expert/explorer/testnet/tx/bf88b22a1d8280182b1718a021076d9e524a342819d509b8745476fc74dbe25e) |
| **Owner Allowlist Approval (`Role::Owner`)** | [`ac7e2d10466f...894373c`](https://stellar.expert/explorer/testnet/tx/ac7e2d10466fbe266a8d1ceabac41435c0a68a80fb9dca01dbe0c52b8894373c) |
| **2nd Agent Registration (`trading`, 10 XLM/tx)** | [`dc32e215dc6f...13294ea`](https://stellar.expert/explorer/testnet/tx/dc32e215dc6f4e5981406b0f60e91e7ab7a7ff28b8c9353f7d07d5f1313294ea) |
| **Vault Treasury Top-Up #1 (+500 XLM)** | [`80ba41b2d23f...358613e`](https://stellar.expert/explorer/testnet/tx/80ba41b2d23f54242fbc68bde230eaaf0f64a2cd7dca779c426f7d73a358613e) |
| **Vault Treasury Top-Up #2 (+500 XLM)** | [`b7295d8853cf...1f723ee`](https://stellar.expert/explorer/testnet/tx/b7295d8853cff072f22ee4e9fe8427136f36131ec4b5da7758245ad1c1f723ee) |

---

## 🎯 Why Aegis402 Exists

Giving an autonomous AI agent a standard Stellar private key is a blank check:
1. **Prompt Injection:** Malicious web pages or API responses can hijack an LLM into paying an attacker's address.
2. **Runaway Retry Loops:** A faulty agent loop can drain a treasury in seconds across paid HTTP 402 endpoints.
3. **Zero Fleet Governance:** Teams running multiple specialized agents (research, trading, ops) cannot isolate caps, expire session keys, or audit native on-chain spending events.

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

Additionally, agents are strictly blocked from calling any non-`transfer` method or modifying vault policies (`ActionNotAllowed — #3`), and every state change emits native `#[contractevent]` logs (`PaymentApproved`, `AgentConfigured`, `VaultPauseToggled`, `AllowlistUpdated`) indexed live over Stellar RPC.

---

## 🔍 Transparency Note (On-Chain vs. Demo Mock)

* **100% On-Chain (Stellar Testnet):** `AegisAccount v2` Rust/Soroban contract, Ed25519 `__check_auth` validation, multi-agent fleet policies (`upsert_agent`, `set_agent_active`), merchant & token allowlists (`set_merchant`, `set_token_allowed`), Global Kill-Switch (`set_paused`), XLM SAC transfers, and Dual Stellar RPC `getEvents` indexing.
* **Local Mock for x402 API Endpoints:** In `npm run demo` and the *Attack Arena*, the HTTP 402 endpoints (`/api/market-feed`, `/api/malicious-drop`, `/api/expensive-report`) simulate paid APIs while verifying real Stellar Testnet settlement hashes over RPC.

---

## 📁 Repository Structure

```text
aegis402-stellar/
├── contracts/aegis-account/   # Soroban v2 Smart Account (__check_auth + 11 unit tests, zero unsafe)
├── agent-cli/                 # Soroban Auth v2 signer, 6-scenario x402 demo, setup-v2 & MCP v2 server
├── dashboard/                 # v4 Obsidian Command Console, 7-Guardrail Matrix & Dual RPC Indexer
├── scripts/                   # Testnet deployment & funding scripts (v1 & v2)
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

### 3. Run the 6-Scenario Live Multi-Agent Testnet Demo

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
