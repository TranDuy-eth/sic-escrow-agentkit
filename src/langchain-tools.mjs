import { DynamicStructuredTool } from "@langchain/core/tools";
import { buildSicActions } from "./agentkit-provider.mjs";
import { createSicSafetyGuard } from "./safety.mjs";

/**
 * Creates `@langchain/core/tools` DynamicStructuredTool instances for all 15
 * safety-guarded SIC Escrow actions, returning JSON strings on invocation.
 */
export function createSicLangChainTools(config = {}) {
  const guard = createSicSafetyGuard({
    allowWrites: config.allowWrites,
    mainnet: config.mainnet ?? config.allowMainnet,
    maxTaskUsdc: config.maxTaskUsdc,
    privateKey: config.privateKey,
  });

  const safeConfig = {
    rpcUrl: config.rpcUrl ?? config.SIC_RPC_URL ?? undefined,
    escrow: config.escrow ?? config.escrowAddress ?? config.SIC_ESCROW_ADDRESS ?? undefined,
    usdc: config.usdc ?? config.usdcAddress ?? config.SIC_USDC_ADDRESS ?? undefined,
    chainId: config.chainId ?? undefined,
    networkId: config.networkId ?? undefined,
    allowWrites: config.allowWrites,
    mainnet: config.mainnet ?? config.allowMainnet,
    maxTaskUsdc: config.maxTaskUsdc,
  };

  const actions = buildSicActions(safeConfig, config.walletProvider, guard);

  return actions.map(
    (action) =>
      new DynamicStructuredTool({
        name: action.name,
        description: action.description,
        schema: action.schema,
        func: async (input) => action.invoke(input),
      }),
  );
}
