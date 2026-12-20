import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createSicSafetyGuard } from "./safety.mjs";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");
const requireFromHere = createRequire(import.meta.url);

function parseOptionalBool(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (norm === "true" || norm === "1" || norm === "yes") return true;
    if (norm === "false" || norm === "0" || norm === "no") return false;
  }
  return undefined;
}

/**
 * Resolves the local `node_modules/sic-escrow-mcp/dist/mcp.js` entrypoint,
 * falling back to `npx -y sic-escrow-mcp` when not locally installed.
 */
export function resolveSicMcpCommand(overrides = {}) {
  if (typeof overrides.command === "string" && overrides.command.trim()) {
    return {
      command: overrides.command.trim(),
      args: Array.isArray(overrides.args) ? overrides.args.map(String) : [],
    };
  }

  if (overrides.useNpx !== true) {
    try {
      const pkgJsonPath = requireFromHere.resolve("sic-escrow-mcp/package.json");
      const localMcpScript = path.join(path.dirname(pkgJsonPath), "dist", "mcp.js");
      if (existsSync(localMcpScript)) {
        return {
          command: process.execPath,
          args: [localMcpScript],
        };
      }
    } catch {
      // Fallback to npx below
    }
  }

  return {
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", "sic-escrow-mcp"],
  };
}

/**
 * Spawns `sic-escrow-mcp` over MCP stdio transport with sanitized environment variables
 * and default-safe write/mainnet/spend guardrails.
 */
export async function connectSicMcpStdio(envOverrides = {}) {
  const mergedInput =
    envOverrides && typeof envOverrides.env === "object" && envOverrides.env !== null
      ? { ...envOverrides, ...envOverrides.env }
      : { ...(envOverrides ?? {}) };

  const rpcUrl = mergedInput.SIC_RPC_URL ?? mergedInput.rpcUrl ?? process.env.SIC_RPC_URL;
  const escrowAddress =
    mergedInput.SIC_ESCROW_ADDRESS ??
    mergedInput.escrowAddress ??
    mergedInput.escrow ??
    process.env.SIC_ESCROW_ADDRESS;
  const usdcAddress =
    mergedInput.SIC_USDC_ADDRESS ??
    mergedInput.usdcAddress ??
    mergedInput.usdc ??
    process.env.SIC_USDC_ADDRESS;

  const allowWritesOpt =
    parseOptionalBool(mergedInput.allowWrites) ??
    parseOptionalBool(mergedInput.SIC_ALLOW_WRITES) ??
    parseOptionalBool(mergedInput.SIC_MCP_ALLOW_WRITES);

  const mainnetOpt =
    parseOptionalBool(mergedInput.mainnet) ??
    parseOptionalBool(mergedInput.allowMainnet) ??
    parseOptionalBool(mergedInput.SIC_MAINNET);

  const maxTaskUsdc =
    mergedInput.SIC_MCP_MAX_TASK_USDC ??
    mergedInput.SIC_MAX_TASK_USDC ??
    mergedInput.maxTaskUsdc ??
    process.env.SIC_MCP_MAX_TASK_USDC ??
    process.env.SIC_MAX_TASK_USDC ??
    "5";

  const rawPrivateKey =
    mergedInput.SIC_PRIVATE_KEY ?? mergedInput.privateKey ?? process.env.SIC_PRIVATE_KEY ?? null;

  const guard = createSicSafetyGuard({
    allowWrites: allowWritesOpt,
    mainnet: mainnetOpt,
    maxTaskUsdc: String(maxTaskUsdc),
    privateKey: rawPrivateKey,
  });

  guard.assertChainAllowed({
    chainId: mergedInput.chainId,
    rpcUrl,
    networkId: mergedInput.networkId,
  });

  const baseEnv = getDefaultEnvironment();
  delete baseEnv.SIC_PRIVATE_KEY;
  delete baseEnv.PRIVATE_KEY;
  delete baseEnv.SIC_ALLOW_WRITES;
  delete baseEnv.SIC_MCP_ALLOW_WRITES;
  delete baseEnv.SIC_MAINNET;

  const childEnv = {
    ...baseEnv,
    SIC_MAINNET: guard.mainnet ? "true" : "false",
    SIC_MCP_ALLOW_WRITES: guard.allowWrites ? "true" : "false",
    SIC_MCP_MAX_TASK_USDC: guard.maxTaskUsdc,
  };

  if (rpcUrl) childEnv.SIC_RPC_URL = String(rpcUrl);
  if (escrowAddress) childEnv.SIC_ESCROW_ADDRESS = String(escrowAddress);
  if (usdcAddress) childEnv.SIC_USDC_ADDRESS = String(usdcAddress);

  // Never pass SIC_PRIVATE_KEY to the child process unless writes are explicitly enabled.
  if (guard.allowWrites && typeof rawPrivateKey === "string" && rawPrivateKey.trim().length > 0) {
    childEnv.SIC_PRIVATE_KEY = rawPrivateKey.trim();
  }

  const { command, args } = resolveSicMcpCommand(mergedInput);

  const transport = new StdioClientTransport({
    command,
    args,
    env: childEnv,
    stderr: "pipe",
  });

  let recentStderr = "";
  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      recentStderr = (recentStderr + String(chunk)).slice(-4096);
    });
  }

  const client = new Client(
    { name: "sic-escrow-agentkit-mcp-bridge", version: "0.1.0" },
    { capabilities: {} },
  );

  try {
    await client.connect(transport);
  } catch (error) {
    const extra = recentStderr.trim() ? ` (${guard.scrub(recentStderr.trim())})` : "";
    throw guard.scrubError(
      new Error(`Failed to connect to sic-escrow-mcp over stdio: ${error?.message ?? error}${extra}`),
    );
  }

  let closed = false;

  async function listTools() {
    try {
      const response = await client.listTools();
      const tools = Array.isArray(response?.tools) ? [...response.tools] : [];
      // Support both `const tools = await bridge.listTools()` and `const { tools } = await bridge.listTools()`
      Object.defineProperty(tools, "tools", {
        value: tools,
        enumerable: false,
        configurable: false,
      });
      return tools;
    } catch (error) {
      throw guard.scrubError(error);
    }
  }

  async function callTool(name, toolArgs = {}) {
    try {
      if (name === "sic_post_task" && toolArgs && typeof toolArgs === "object") {
        if (toolArgs.amountUsdc !== undefined) {
          guard.assertSpendCap(toolArgs.amountUsdc);
        } else if (toolArgs.amount !== undefined) {
          guard.assertSpendCap(toolArgs.amount, { isBaseUnits: true });
        }
      }

      if (guard.isWriteAction(name) && !guard.allowWrites) {
        // Still exercise the MCP server when RPC is configured, or return canonical dryRun payload if offline.
        if (!rpcUrl || !escrowAddress || !usdcAddress) {
          return guard.guardWrite(name, { ...toolArgs }, async () => {});
        }
      }

      const rawResult = await client.callTool({
        name,
        arguments: toolArgs ?? {},
      });

      const textOutput = (rawResult?.content ?? [])
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => guard.scrub(part.text))
        .join("\n")
        .trim();

      if (rawResult?.isError) {
        throw new Error(textOutput || `SIC MCP tool "${name}" failed.`);
      }

      if (!textOutput) {
        return null;
      }

      try {
        return JSON.parse(textOutput);
      } catch {
        return { text: textOutput };
      }
    } catch (error) {
      throw guard.scrubError(error);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      await client.close();
    } catch {
      // Ignore shutdown errors
    }
    try {
      await transport.close();
    } catch {
      // Ignore shutdown errors
    }
  }

  function redactedView() {
    return {
      connected: !closed,
      command,
      rpcUrl: rpcUrl ?? null,
      escrowAddress: escrowAddress ?? null,
      usdcAddress: usdcAddress ?? null,
      guard: guard.toJSON(),
    };
  }

  return Object.freeze({
    guard,
    get allowWrites() {
      return guard.allowWrites;
    },
    listTools,
    callTool,
    close,
    [Symbol.asyncDispose]: close,
    toJSON: redactedView,
    [INSPECT_CUSTOM]: redactedView,
  });
}
