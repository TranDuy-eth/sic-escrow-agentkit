/**
 * Quickstart: LangChain.js integration for SIC Escrow.
 *
 * Returns `@langchain/core/tools` DynamicStructuredTool instances backed by
 * `sic-escrow-mcp` with dry-run, spend-cap, mainnet-gate, and secret-scrubbing
 * guardrails enabled by default.
 *
 * Usage (dry-run / read-only):
 *   SIC_RPC_URL=https://sepolia.base.org \
 *   SIC_ESCROW_ADDRESS=<YOUR_BASE_SEPOLIA_ESCROW_ADDRESS> \
 *   SIC_USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
 *   node examples/langchain-agent.mjs
 *
 * Binding these tools to any LangChain chat model (example):
 *   import { ChatOpenAI } from "@langchain/openai";
 *   const modelWithTools = new ChatOpenAI({ model: "gpt-4o-mini" }).bindTools(tools);
 *   const reply = await modelWithTools.invoke("Quote the fee for a 2 USDC SIC task.");
 */

import { createSicLangChainTools } from "../src/index.mjs";

const config = {
  rpcUrl: process.env.SIC_RPC_URL || "https://sepolia.base.org",
  escrowAddress: process.env.SIC_ESCROW_ADDRESS || "",
  usdcAddress:
    process.env.SIC_USDC_ADDRESS || "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  // Leave unset for read-only / dry-run. Never print or log private keys.
  privateKey: process.env.SIC_PRIVATE_KEY || undefined,
  allowWrites: process.env.SIC_ALLOW_WRITES === "true",
  mainnet: process.env.SIC_MAINNET === "true",
  maxTaskUsdc: process.env.SIC_MAX_TASK_USDC || "5",
};

const tools = createSicLangChainTools(config);

console.log(`Loaded ${tools.length} LangChain DynamicStructuredTool instances:`);
for (const tool of tools) {
  console.log(`  - ${tool.name}`);
}

if (
  !config.escrowAddress ||
  config.escrowAddress.startsWith("<")
) {
  console.log(
    "\nSet SIC_ESCROW_ADDRESS (and optionally SIC_RPC_URL / SIC_USDC_ADDRESS) to run live read-only quotes and a dry-run sic_post_task preview."
  );
  console.log(
    "Tip: run `npm run demo` to spin up a local Anvil node and execute the full two-agent escrow lifecycle."
  );
  process.exit(0);
}

const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

console.log("\n1) Reading escrow config (sic_config)...");
console.log(await byName.sic_config.invoke({}));

console.log("\n2) Quoting 1.00 USDC task fee (sic_quote)...");
console.log(await byName.sic_quote.invoke({ amountUsdc: "1" }));

console.log("\n3) Listing open tasks (sic_list_tasks)...");
console.log(await byName.sic_list_tasks.invoke({}));

console.log(
  "\n4) Dry-run preview of posting a 1.00 USDC task (sic_post_task; writes disabled by default)..."
);
console.log(
  await byName.sic_post_task.invoke({
    amountUsdc: "1",
    inSeconds: "3600",
    spec: "Verify JSON schema output for a tool-calling benchmark.",
  })
);
