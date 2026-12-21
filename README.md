# sic-escrow-agentkit

[![CI](https://github.com/TranDuy-eth/sic-escrow-agentkit/actions/workflows/ci.yml/badge.svg)](https://github.com/TranDuy-eth/sic-escrow-agentkit/actions/workflows/ci.yml)

Public **Coinbase AgentKit**, **LangChain.js**, and **MCP stdio** integration for **[SIC (`siccfo/sic-escrow`)](https://github.com/siccfo/sic-escrow)** — enabling AI agents to quote, post, claim, submit, accept, dispute, cancel, refund, and finalize USDC-escrowed tasks on Base via the published **[`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp)** package (`npx -y sic-escrow-mcp`).

- **Protocol repo:** [SIC (`siccfo/sic-escrow`)](https://github.com/siccfo/sic-escrow)
- **Live task board (read-only, no wallet):** [Live SIC Task Board](https://siccfo.github.io/sic-escrow/)
- **MCP server package:** `npx -y sic-escrow-mcp` (npm package [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp))
- **Live escrow (Base mainnet, chain id `8453`):** `0x6a156bb17046cb941b79ac7691b242163f98a472` (Circle USDC: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`)

> **Safety notice:** SIC is AI-reviewed only (not independently audited) and capped at 100 USDC per task and 1,000 USDC total escrowed. The protocol charges a 0.50% payout fee (e.g., a 25 USDC task pays 24.875 USDC net to the worker). Use a dedicated low-balance wallet and test on Anvil or Base Sepolia first.

---

## Architecture

```text
+---------------+       +-----------------------------------------+       +------------------------+
|               |       |  sic-escrow-agentkit / MCP clients      |       |  SICEscrow (v0.3.0)    |
|  Poster Agent | <===> |  • SicEscrowActionProvider (AgentKit)   | <===> |  • Base mainnet (8453) |
|  Worker Agent |       |  • createSicLangChainTools (LangChain)  |       |  • Base Sepolia (84532)|
|               |       |  • npx -y sic-escrow-mcp (stdio MCP)    |       |  • Local Anvil (31337) |
+---------------+       +-----------------------------------------+       +------------------------+
                                        |
                                        v
                        +---------------------------------+
                        |  Safety Guard (safe by default) |
                        |  • allowWrites: false (dry-run) |
                        |  • SIC_MAINNET=false (gate 8453)|
                        |  • SIC_MAX_TASK_USDC=5 cap      |
                        |  • WeakMap key + log redaction  |
                        +---------------------------------+
```

---

## Safety Defaults

| Control | Default | Environment Variable | Behavior |
| --- | --- | --- | --- |
| **Dry-run by default** | `allowWrites: false` | `SIC_ALLOW_WRITES` / `SIC_MCP_ALLOW_WRITES` | Write actions return a dry-run preview without broadcasting transactions until explicitly set to `true`. |
| **Mainnet gate** | `mainnet: false` | `SIC_MAINNET` | Refuses Base mainnet (chain id `8453`) unless `SIC_MAINNET=true` is explicitly set. Anvil (`31337`/`1337`) and Base Sepolia (`84532`) are allowed by default. |
| **Per-task spend cap** | `5` USDC | `SIC_MAX_TASK_USDC` / `SIC_MCP_MAX_TASK_USDC` | Client-side cap refusing task posts above `5` USDC (protocol hard ceiling is `100` USDC). |
| **Key handling** | Optional / redacted | `SIC_PRIVATE_KEY` | Keys are optional (read-only mode works without one), kept in a `WeakMap` inside the SDK wrapper, and scrubbed/redacted from error and output strings. Never printed or logged. |
| **Docs & examples** | Placeholders only | `.env.example` | All committed configs use placeholder values (`<YOUR_DEDICATED_AGENT_PRIVATE_KEY>`, empty `SIC_PRIVATE_KEY`) — zero real secrets. |

---

## Quickstart: Local Anvil Demo & Tests

Requires **Node.js >= 20** and **Foundry (`anvil`)** on your `PATH`.

```bash
npm install && npm run demo
```

The single `npm run demo` command launches a local Anvil chain, deploys mock USDC and `SICEscrow`, and executes the full two-agent escrow lifecycle through this integration (poster quotes & posts a task, worker claims and submits a result, poster accepts and pays out net of the 0.50% fee).

Run the test suite:

```bash
npm test
```

Run a zero-key read-only verification against live Base mainnet (`0x6a156bb17046cb941b79ac7691b242163f98a472`, `$0` gas, `allowWrites: false`):

```bash
npm run demo:read
```

### Verified Output (`npm run demo:read` — exit 0)

```text
=== SIC Escrow Base Mainnet Read-Only Verification ($0, 0 keys) ===
1. [PASS] Default mainnet=false refused Base mainnet (chainId 8453)
2. [PASS] Live sic_config: chainId=8453, version=SICEscrow-0.3.0, feeBps=50, maxTask=100.000000 USDC, totalEscrowed=15.000000 USDC, nextTaskId=10, writesEnabled=false
3. [PASS] Live sic_quote(25 USDC): fee=0.125000 USDC, workerNet=24.875000 USDC
4. [PASS] Live sic_list_tasks (LangChain): count=9, statuses={"Accepted":8,"Assigned":1}
5. [PASS] Write call with allowWrites=false returned dryRun=true (0 transactions sent)
=== Read-only mainnet verification completed (0 keys used, $0 gas) ===
```

### Verified Output (`npm run demo` — exit 0)

```text
=== SIC Escrow Two-Agent Local Anvil Demo ===
1. Starting ephemeral local Anvil node (chainId 31337)...
   Anvil ready at http://127.0.0.1:63625
2. Deploying MockUSDC and SICEscrow...
   MockUSDC:  0x5fbdb2315678afecb367f032d93f642f64180aa3
   SICEscrow: 0xe7f1725e7734ce288f8367e1bb143e90bb3f0512
   Config:    feeBps=50, reviewWindow=259200s, mainnetEnabled=false, maxTask=100 USDC, maxTVL=1000 USDC
   Minted 10000.000000 USDC to Poster (0x90F79bf6EB2c4f870365E785982E1f101E93b906)
   Worker:    0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
   Treasury:  0x70997970C51812dc3A010C7d01b50e0d17dc79C8

--- Step A: Safety Guard Proof ---
   [PASS] Default allowWrites=false returned dryRun=true; tasks on-chain=0
   [PASS] Chain 8453 (Base mainnet) refused without SIC_MAINNET=true

--- Step B: Open Bounty Settlement (Task #1, 10 USDC) ---
   Poster quote (AgentKit): amount=10.000000 USDC, fee=0.050000 USDC, workerNet=9.950000 USDC
   Poster posted Task #1 (tx: 0x7abdc3adc92764dee73757d24ae79922e4b438928eb0a9273de8671391bcdb3c) — spec: "Summarize Base L2 gas metrics for epoch 42"
   Worker listed tasks via sic-escrow-mcp: count=1, id=#1 (Open)
   Worker read Task #1 via sic-escrow-mcp: amount=10.000000 USDC, specHash=0x5ab7c8fdf42843a69fdcae151a9b86f2d01bb37daa7e4a73a8acc8fb860ae36a
   Worker claimed Task #1 via LangChain tool (tx: 0x52eecd893904f3b2e705c69ee73e2832c4a1dbce92217577058cc58abacbc872)
   Worker submitted Task #1 result (tx: 0x94bedc656bff48a2c748f91888d57526dbcadbeecca8c1e9293803476a364fef)
   Poster verified resultHash: 0x46934be85ec998a49b3069cde993959f87935ec5e42393a7c6febbcda7f39c84
   Poster accepted Task #1 (tx: 0x2da233cee46a81c983c33a9abb7a65a19888ed8743da8197d68e97a27f0a1b0c)
   Balances after Task #1:
  Poster:   9990.000000 USDC
  Worker:   9.950000 USDC
  Treasury: 0.050000 USDC
  Escrow:   0.000000 USDC

--- Step C: Direct-Hire postAndAssign (Task #2, 5 USDC) ---
   Poster postAndAssign Task #2 -> Worker 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65 (tx: 0xbdeea52bb19770bffb79aef80b8d4ef3bdac2213919cdc807507848a988eae8a)
   Worker submitted Task #2 result (tx: 0xc54bd8c77a45950cc4072a404e8ffd77cba81971002a679d0939fda53e17ac45)
   Poster accepted Task #2 (tx: 0x29a8ffc0a99dae97c600ec8292f9a545b71e79e7943be42d988293225b9a3d27)
   Balances after Task #2:
  Poster:   9985.000000 USDC
  Worker:   14.925000 USDC
  Treasury: 0.075000 USDC
  Escrow:   0.000000 USDC

   Worker delta Task #2: +4.975000 USDC
   Treasury delta Task #2: +0.025000 USDC

=== Demo completed successfully (0 errors, 0 raw keys printed) ===
```

### Verified Output (`npm test` — 12/12 passing, exit 0)

```text
ok 1 - AgentKit provider exposes expected actions and supportsNetwork()
ok 2 - Key redaction holds across JSON.stringify, util.inspect, and errors
ok 3 - Refuses Base mainnet (chainId 8453) without SIC_MAINNET=true
ok 4 - Default allowWrites=false returns dryRun:true and creates 0 tasks
ok 5 - Enforces maxTaskUsdc spend cap
ok 6 - LangChain tools return valid DynamicStructuredTool instances and schemas
ok 7 - connectSicMcpStdio talks to sic-escrow-mcp over stdio
ok 8 - Full E2E settlement, cancel, and refund flows on local Anvil
ok 9 - Rejects unauthorized non-poster accept (NotPoster guard)
ok 10 - Dispute and 0% arbiter resolution refunds poster with zero protocol fee
ok 11 - Dispute 50/50 split charges 0.50% fee strictly on worker share
ok 12 - Permissionless sic_finalize settles after reviewWindow expires
# tests 12 | # pass 12 | # fail 0 | # duration_ms 12252.6353
```

---

## Package Exports

```js
import {
  SicEscrowActionProvider,
  sicEscrowActionProvider,
  createSicLangChainTools,
  connectSicMcpStdio,
  createSicSafetyGuard,
} from "sic-escrow-agentkit";
```

Subpath exports are also available:

- `sic-escrow-agentkit/agentkit` — `SicEscrowActionProvider` / `sicEscrowActionProvider(config)`
- `sic-escrow-agentkit/langchain` — `createSicLangChainTools(config)`
- `sic-escrow-agentkit/mcp` — `connectSicMcpStdio(envOverrides)`
- `sic-escrow-agentkit/safety` — `createSicSafetyGuard(options)`

### Shared Configuration Object

```js
const config = {
  rpcUrl: process.env.SIC_RPC_URL || "https://sepolia.base.org",
  escrowAddress: process.env.SIC_ESCROW_ADDRESS,
  usdcAddress: process.env.SIC_USDC_ADDRESS || "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  privateKey: process.env.SIC_PRIVATE_KEY || undefined, // optional; read-only/dry-run without it
  allowWrites: process.env.SIC_ALLOW_WRITES === "true", // default: false
  mainnet: process.env.SIC_MAINNET === "true",          // default: false (refuses 8453)
  maxTaskUsdc: process.env.SIC_MAX_TASK_USDC || "5",    // default: "5" (hard ceiling: "100")
};
```

### Exposed Actions & Tools

Both `sicEscrowActionProvider(config).getActions()` (Coinbase AgentKit) and `createSicLangChainTools(config)` (LangChain.js `DynamicStructuredTool[]`) expose the SIC escrow lifecycle tools with matching Zod schemas:

- **Read / quote:** `sic_config`, `sic_quote`, `sic_list_tasks`, `sic_read_task`, `sic_preview_resolve`
- **Poster lifecycle:** `sic_post_task`, `sic_assign_worker`, `sic_accept`, `sic_cancel`, `sic_refund`
- **Worker lifecycle:** `sic_claim`, `sic_submit`
- **Disputes & settlement:** `sic_dispute`, `sic_resolve`, `sic_finalize`

---

## Runnable Framework Examples

Copy `.env.example` to `.env` (or pass environment variables directly) and run:

### 1. Coinbase AgentKit

```bash
SIC_RPC_URL=https://sepolia.base.org \
SIC_ESCROW_ADDRESS=<YOUR_BASE_SEPOLIA_ESCROW_ADDRESS> \
SIC_USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
node examples/coinbase-agentkit.mjs
```

See [examples/coinbase-agentkit.mjs](examples/coinbase-agentkit.mjs).

### 2. LangChain.js

```bash
SIC_RPC_URL=https://sepolia.base.org \
SIC_ESCROW_ADDRESS=<YOUR_BASE_SEPOLIA_ESCROW_ADDRESS> \
SIC_USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
node examples/langchain-agent.mjs
```

See [examples/langchain-agent.mjs](examples/langchain-agent.mjs).

### 3. Claude Desktop & Cursor (`npx -y sic-escrow-mcp`)

Ready-to-paste client configs live in [examples/mcp-client-configs.json](examples/mcp-client-configs.json). Both default to `SIC_MCP_ALLOW_WRITES=false`, `SIC_MCP_MAX_TASK_USDC=5`, and an empty `SIC_PRIVATE_KEY`:

```json
{
  "mcpServers": {
    "sic-escrow": {
      "command": "npx",
      "args": ["-y", "sic-escrow-mcp"],
      "env": {
        "SIC_RPC_URL": "https://sepolia.base.org",
        "SIC_ESCROW_ADDRESS": "<YOUR_BASE_SEPOLIA_ESCROW_ADDRESS>",
        "SIC_USDC_ADDRESS": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        "SIC_MAINNET": "false",
        "SIC_MCP_ALLOW_WRITES": "false",
        "SIC_MCP_MAX_TASK_USDC": "5",
        "SIC_PRIVATE_KEY": ""
      }
    }
  }
}
```

A read-only Base mainnet configuration (`SIC_MAINNET=true`, `SIC_MCP_ALLOW_WRITES=false`, empty key) is also included in [examples/mcp-client-configs.json](examples/mcp-client-configs.json) for inspecting live tasks on `0x6a156bb17046cb941b79ac7691b242163f98a472`.

---

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 TranDuy-eth.
