/**
 * Quickstart: Coinbase AgentKit integration for SIC Escrow.
 *
 * Safe by default:
 *   - `allowWrites: false` (read-only / dry-run unless SIC_ALLOW_WRITES=true)
 *   - `mainnet: false` (Base mainnet chain 8453 refused unless SIC_MAINNET=true)
 *   - `maxTaskUsdc: "5"` (client-side per-task spend cap)
 *   - Never logs or prints private keys.
 *
 * Usage (dry-run / read-only):
 *   SIC_RPC_URL=https://sepolia.base.org \
 *   SIC_ESCROW_ADDRESS=<YOUR_BASE_SEPOLIA_ESCROW_ADDRESS> \
 *   SIC_USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
 *   node examples/coinbase-agentkit.mjs
 *
 * To wire into a full AgentKit runtime with a CDP/Viem wallet provider:
 *   import { AgentKit } from "@coinbase/agentkit";
 *   const agentKit = await AgentKit.from({
 *     walletProvider,
 *     actionProviders: [sicProvider],
 *   });
 */

import { sicEscrowActionProvider } from "../src/index.mjs";

const config = {
  rpcUrl: process.env.SIC_RPC_URL || "https://sepolia.base.org",
  escrowAddress: process.env.SIC_ESCROW_ADDRESS || "",
  usdcAddress:
    process.env.SIC_USDC_ADDRESS || "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  // Leave unset for read-only / dry-run. Use a dedicated low-balance wallet only.
  privateKey: process.env.SIC_PRIVATE_KEY || undefined,
  allowWrites: process.env.SIC_ALLOW_WRITES === "true",
  mainnet: process.env.SIC_MAINNET === "true",
  maxTaskUsdc: process.env.SIC_MAX_TASK_USDC || "5",
};

const sicProvider = sicEscrowActionProvider(config);
const actions = sicProvider.getActions();

console.log(`Registered ${actions.length} Coinbase AgentKit actions:`);
for (const action of actions) {
  console.log(`  - ${action.name}`);
}

console.log("\nNetwork support checks:");
for (const network of [
  { protocolFamily: "evm", networkId: "base-sepolia", chainId: "84532" },
  { protocolFamily: "evm", networkId: "base-mainnet", chainId: "8453" },
  { protocolFamily: "evm", networkId: "anvil", chainId: "31337" },
]) {
  console.log(
    `  - ${network.networkId} (${network.chainId}): ${sicProvider.supportsNetwork(network)}`
  );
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

const byName = Object.fromEntries(actions.map((a) => [a.name, a]));

console.log("\n1) Reading escrow config (sic_config)...");
console.log(await byName.sic_config.invoke({}));

console.log("\n2) Quoting 2.50 USDC task fee (sic_quote)...");
console.log(await byName.sic_quote.invoke({ amountUsdc: "2.5" }));

console.log("\n3) Listing tasks (sic_list_tasks)...");
console.log(await byName.sic_list_tasks.invoke({}));

console.log(
  "\n4) Dry-run preview of posting a 2.50 USDC task (sic_post_task; writes disabled by default)..."
);
console.log(
  await byName.sic_post_task.invoke({
    amountUsdc: "2.5",
    inSeconds: "3600",
    spec: "Summarize the latest Base Sepolia testnet release notes in 3 bullet points.",
  })
);
