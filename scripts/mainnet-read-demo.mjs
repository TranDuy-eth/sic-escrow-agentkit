import assert from "node:assert/strict";
import { createSicLangChainTools, sicEscrowActionProvider } from "../src/index.mjs";

const BASE_MAINNET_RPC = process.env.SIC_MAINNET_RPC_URL || "https://mainnet.base.org";
const LIVE_ESCROW = "0x6a156bb17046cb941b79ac7691b242163f98a472";
const LIVE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function parseOutput(raw) {
  if (typeof raw === "string") return JSON.parse(raw);
  if (raw && typeof raw === "object" && Array.isArray(raw.content)) {
    const text = raw.content.find((c) => c?.type === "text")?.text;
    if (text) return JSON.parse(text);
  }
  return raw;
}

function getAction(provider, name) {
  const action = provider.getActions().find((a) => a.name === name);
  assert.ok(action, `Missing AgentKit action "${name}"`);
  return action;
}

function getTool(tools, name) {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `Missing LangChain tool "${name}"`);
  return tool;
}

async function main() {
  console.log("=== SIC Escrow Base Mainnet Read-Only Verification ($0, 0 keys) ===");

  // Step 1: Confirm Base mainnet (8453) is refused by default without mainnet=true / SIC_MAINNET=true
  let blockedMsg = "";
  const prevMainnetEnv = process.env.SIC_MAINNET;
  delete process.env.SIC_MAINNET;
  try {
    const blockedProvider = sicEscrowActionProvider({
      rpcUrl: BASE_MAINNET_RPC,
      escrowAddress: LIVE_ESCROW,
      usdcAddress: LIVE_USDC,
      mainnet: false,
      allowWrites: false,
    });
    await getAction(blockedProvider, "sic_config").invoke({});
  } catch (err) {
    blockedMsg = err.message || String(err);
  } finally {
    if (prevMainnetEnv !== undefined) process.env.SIC_MAINNET = prevMainnetEnv;
  }
  assert.match(blockedMsg, /Refusing Base mainnet/i, `Expected mainnet gate refusal, got: ${blockedMsg}`);
  console.log("1. [PASS] Default mainnet=false refused Base mainnet (chainId 8453)");

  // Step 2: Instantiate strictly read-only AgentKit provider + LangChain tools (no privateKey)
  const cfg = {
    rpcUrl: BASE_MAINNET_RPC,
    escrowAddress: LIVE_ESCROW,
    usdcAddress: LIVE_USDC,
    mainnet: true,
    allowWrites: false,
  };
  const provider = sicEscrowActionProvider(cfg);
  const tools = await createSicLangChainTools(cfg);

  // Step 3: Live reads
  const config = parseOutput(await getAction(provider, "sic_config").invoke({}));
  assert.equal(Number(config.chainId), 8453, "Expected Base mainnet chainId 8453");
  assert.equal(config.writesEnabled, false, "Expected writesEnabled=false");
  console.log(
    `2. [PASS] Live sic_config: chainId=${config.chainId}, version=${config.version}, feeBps=${config.feeBps}, maxTask=${config.maxTaskAmountUsdc} USDC, totalEscrowed=${config.totalEscrowedUsdc} USDC, nextTaskId=${config.nextTaskId}, writesEnabled=${config.writesEnabled}`
  );

  const quote = parseOutput(await getAction(provider, "sic_quote").invoke({ amountUsdc: "25" }));
  assert.equal(Number(quote.feeUsdc), 0.125, `Expected 0.125 USDC fee, got ${quote.feeUsdc}`);
  assert.equal(Number(quote.workerNetUsdc), 24.875, `Expected 24.875 USDC workerNet, got ${quote.workerNetUsdc}`);
  console.log(
    `3. [PASS] Live sic_quote(25 USDC): fee=${quote.feeUsdc} USDC, workerNet=${quote.workerNetUsdc} USDC`
  );

  const taskList = parseOutput(await getTool(tools, "sic_list_tasks").invoke({}));
  const statusCounts = {};
  for (const t of taskList.tasks || []) {
    const s = t.status || t.statusName || "Unknown";
    statusCounts[s] = (statusCounts[s] || 0) + 1;
  }
  console.log(
    `4. [PASS] Live sic_list_tasks (LangChain): count=${taskList.count}, statuses=${JSON.stringify(statusCounts)}`
  );

  // Step 4: Verify write action stays dry-run even with mainnet=true when allowWrites=false
  const dryPost = parseOutput(
    await getTool(tools, "sic_post_task").invoke({
      amountUsdc: "1",
      inSeconds: "3600",
      spec: "Read-only mainnet safety probe (must stay dry-run)",
    })
  );
  assert.equal(dryPost.dryRun, true, "Expected write call to stay dryRun=true");
  console.log("5. [PASS] Write call with allowWrites=false returned dryRun=true (0 transactions sent)");
  console.log("=== Read-only mainnet verification completed (0 keys used, $0 gas) ===");
}

main().catch((err) => {
  console.error("FAIL:", err.message || err);
  process.exit(1);
});
