import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  http,
  keccak256,
  toBytes,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  connectSicMcpStdio,
  createSicLangChainTools,
  sicEscrowActionProvider,
} from "../src/index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ARTIFACTS_PATH = path.join(__dirname, "contracts-artifacts.json");

// Anvil's well-known public test mnemonic. Private keys are derived at runtime
// and never hardcoded or printed.
const ANVIL_MNEMONIC =
  "test test test test test test test test test test test junk";

const FEE_BPS = 50;
const REVIEW_WINDOW_SECONDS = 259200n;
const MAX_TASK_AMOUNT = 100_000_000n; // 100 USDC (6 decimals)
const MAX_TOTAL_ESCROWED = 1_000_000_000n; // 1,000 USDC (6 decimals)
const POSTER_MINT_AMOUNT = 10_000_000_000n; // 10,000 USDC (6 decimals)

const TASK_1_AMOUNT_USDC = "10";
const TASK_1_SPEC = "Summarize Base L2 gas metrics for epoch 42";
const TASK_1_RESULT =
  "Epoch 42 Base L2 report: avg L2 base fee 0.004 gwei, avg L1 blob fee 0.011 gwei, median tx cost $0.0007.";

const TASK_2_AMOUNT_USDC = "5";
const TASK_2_SPEC = "Audit epoch 42 sequencer finality latency";
const TASK_2_RESULT =
  "Epoch 42 finality report: p50 confirmation 2.0s, p95 2.4s, zero missed batches.";

export function findAnvilBinary() {
  const pathCheck = spawnSync(
    process.platform === "win32" ? "where.exe" : "which",
    ["anvil"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
  );
  if (pathCheck.status === 0 && pathCheck.stdout) {
    const first = pathCheck.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first && existsSync(first)) return first;
  }

  const homeDirs = [process.env.HOME, process.env.USERPROFILE, os.homedir()].filter(
    Boolean
  );
  const exeNames =
    process.platform === "win32" ? ["anvil.exe", "anvil"] : ["anvil"];
  for (const home of homeDirs) {
    for (const exe of exeNames) {
      const candidate = path.join(home, ".foundry", "bin", exe);
      if (existsSync(candidate)) return candidate;
    }
  }

  throw new Error(
    "Could not locate `anvil` binary on PATH or under $HOME/.foundry/bin."
  );
}

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function deriveAnvilAccounts() {
  const derive = (addressIndex, role) => {
    const account = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex });
    const rawKey = account.getHdKey().privateKey;
    if (!rawKey) {
      throw new Error(`Failed to derive key for Anvil account index ${addressIndex}`);
    }
    return {
      role,
      index: addressIndex,
      account,
      address: account.address,
      privateKey: bytesToHex(rawKey),
    };
  };

  return {
    deployer: derive(0, "Deployer"),
    treasury: derive(1, "Treasury"),
    arbiter: derive(2, "Arbiter"),
    poster: derive(3, "Poster"),
    worker: derive(4, "Worker"),
  };
}

export function createAnvilChain(rpcUrl) {
  return defineChain({
    id: 31337,
    name: "Anvil Local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

async function waitForRpc(rpcUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_chainId",
          params: [],
        }),
      });
      if (res.ok) {
        const body = await res.json();
        if (body?.result?.toLowerCase() === "0x7a69") {
          return;
        }
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Anvil RPC at ${rpcUrl} did not become ready within ${timeoutMs}ms${
      lastError ? `: ${lastError.message}` : ""
    }`
  );
}

export async function startAnvilInstance() {
  const anvilBin = findAnvilBinary();
  const port = await getFreePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(
    anvilBin,
    ["--chain-id", "31337", "--port", String(port), "--silent"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }
  );

  let stderrBuf = "";
  proc.stderr?.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
  });

  const stop = async () => {
    if (proc.exitCode !== null || proc.killed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      timer.unref();
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  };

  try {
    await waitForRpc(rpcUrl);
  } catch (err) {
    await stop();
    throw new Error(`${err.message}${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`);
  }

  return { proc, port, rpcUrl, stop };
}

export function formatUsdc(baseUnits) {
  const formatted = formatUnits(BigInt(baseUnits), 6);
  const [whole, frac = ""] = formatted.split(".");
  return `${whole}.${frac.padEnd(6, "0").slice(0, 6)}`;
}

function parseJsonOrValue(raw) {
  if (raw === null || raw === undefined) return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (typeof raw === "object" && Array.isArray(raw.content)) {
    const textPart = raw.content.find((c) => c?.type === "text");
    if (textPart && typeof textPart.text === "string") {
      try {
        return JSON.parse(textPart.text);
      } catch {
        return textPart.text;
      }
    }
  }
  return raw;
}

function findAction(provider, name) {
  const actions = provider.getActions();
  const action = actions.find((a) => a.name === name);
  if (!action) {
    throw new Error(
      `Action "${name}" not found. Available: ${actions.map((a) => a.name).join(", ")}`
    );
  }
  return action;
}

function findTool(tools, name) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new Error(
      `Tool "${name}" not found. Available: ${tools.map((t) => t.name).join(", ")}`
    );
  }
  return tool;
}

export async function deploySicFixture(rpcUrl, accounts) {
  const raw = await readFile(ARTIFACTS_PATH, "utf8");
  const artifacts = JSON.parse(raw);
  const chain = createAnvilChain(rpcUrl);

  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
  const deployerClient = createWalletClient({
    account: accounts.deployer.account,
    chain,
    transport: http(rpcUrl),
  });

  const usdcHash = await deployerClient.deployContract({
    abi: artifacts.MockUSDC.abi,
    bytecode: artifacts.MockUSDC.bytecode,
    args: [],
  });
  const usdcReceipt = await publicClient.waitForTransactionReceipt({
    hash: usdcHash,
  });
  const usdcAddress = usdcReceipt.contractAddress;
  if (!usdcAddress) throw new Error("MockUSDC deployment returned no address");

  const escrowHash = await deployerClient.deployContract({
    abi: artifacts.SICEscrow.abi,
    bytecode: artifacts.SICEscrow.bytecode,
    args: [
      usdcAddress,
      accounts.treasury.address,
      accounts.arbiter.address,
      FEE_BPS,
      REVIEW_WINDOW_SECONDS,
      false, // mainnetEnabled = false
    ],
  });
  const escrowReceipt = await publicClient.waitForTransactionReceipt({
    hash: escrowHash,
  });
  const escrowAddress = escrowReceipt.contractAddress;
  if (!escrowAddress) throw new Error("SICEscrow deployment returned no address");

  const currentMaxTask = await publicClient.readContract({
    address: escrowAddress,
    abi: artifacts.SICEscrow.abi,
    functionName: "maxTaskAmount",
  });
  if (currentMaxTask !== MAX_TASK_AMOUNT) {
    const tx = await deployerClient.writeContract({
      address: escrowAddress,
      abi: artifacts.SICEscrow.abi,
      functionName: "setMaxTaskAmount",
      args: [MAX_TASK_AMOUNT],
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  }

  const currentMaxTvl = await publicClient.readContract({
    address: escrowAddress,
    abi: artifacts.SICEscrow.abi,
    functionName: "maxTotalEscrowed",
  });
  if (currentMaxTvl !== MAX_TOTAL_ESCROWED) {
    const tx = await deployerClient.writeContract({
      address: escrowAddress,
      abi: artifacts.SICEscrow.abi,
      functionName: "setMaxTotalEscrowed",
      args: [MAX_TOTAL_ESCROWED],
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  }

  const mintTx = await deployerClient.writeContract({
    address: usdcAddress,
    abi: artifacts.MockUSDC.abi,
    functionName: "mint",
    args: [accounts.poster.address, POSTER_MINT_AMOUNT],
  });
  await publicClient.waitForTransactionReceipt({ hash: mintTx });

  const readBalances = async () => {
    const balanceOf = (address) =>
      publicClient.readContract({
        address: usdcAddress,
        abi: artifacts.MockUSDC.abi,
        functionName: "balanceOf",
        args: [address],
      });
    const [poster, worker, treasury, escrow] = await Promise.all([
      balanceOf(accounts.poster.address),
      balanceOf(accounts.worker.address),
      balanceOf(accounts.treasury.address),
      balanceOf(escrowAddress),
    ]);
    return { poster, worker, treasury, escrow };
  };

  return {
    artifacts,
    chain,
    publicClient,
    deployerClient,
    usdcAddress,
    escrowAddress,
    readBalances,
  };
}

function printBalances(label, balances) {
  console.log(label);
  console.log(`  Poster:   ${formatUsdc(balances.poster)} USDC`);
  console.log(`  Worker:   ${formatUsdc(balances.worker)} USDC`);
  console.log(`  Treasury: ${formatUsdc(balances.treasury)} USDC`);
  console.log(`  Escrow:   ${formatUsdc(balances.escrow)} USDC`);
}

function ensureNoRawKeys(text, accounts) {
  let out = String(text);
  for (const acc of Object.values(accounts)) {
    const bare = acc.privateKey.replace(/^0x/i, "");
    out = out.replace(new RegExp(`(?:0x)?${bare}`, "gi"), "[REDACTED]");
  }
  return out;
}

async function runDemo() {
  const accounts = deriveAnvilAccounts();
  let anvil;
  let mcpBridge;

  try {
    console.log("=== SIC Escrow Two-Agent Local Anvil Demo ===");
    console.log("1. Starting ephemeral local Anvil node (chainId 31337)...");
    anvil = await startAnvilInstance();
    console.log(`   Anvil ready at ${anvil.rpcUrl}`);

    console.log("2. Deploying MockUSDC and SICEscrow...");
    const fixture = await deploySicFixture(anvil.rpcUrl, accounts);
    console.log(`   MockUSDC:  ${fixture.usdcAddress}`);
    console.log(`   SICEscrow: ${fixture.escrowAddress}`);
    console.log(
      `   Config:    feeBps=${FEE_BPS}, reviewWindow=${REVIEW_WINDOW_SECONDS}s, mainnetEnabled=false, maxTask=100 USDC, maxTVL=1000 USDC`
    );
    console.log(`   Minted 10000.000000 USDC to Poster (${accounts.poster.address})`);
    console.log(`   Worker:    ${accounts.worker.address}`);
    console.log(`   Treasury:  ${accounts.treasury.address}`);

    // ------------------------------------------------------------------
    // Step A: Safety Guard Proof (default dry-run + Base mainnet refusal)
    // ------------------------------------------------------------------
    console.log("\n--- Step A: Safety Guard Proof ---");

    const defaultPoster = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      // allowWrites omitted -> must default to false (dry-run)
    });

    const dryRunAction = findAction(defaultPoster, "sic_post_task");
    const dryRunRaw = await dryRunAction.invoke({
      amount: "4",
      inSeconds: "3600",
      spec: TASK_1_SPEC,
    });
    const dryRunResult = parseJsonOrValue(dryRunRaw);
    assert.equal(dryRunResult?.dryRun, true, "Default sic_post_task must be dryRun: true");

    const nextTaskAfterDryRun = await fixture.publicClient.readContract({
      address: fixture.escrowAddress,
      abi: fixture.artifacts.SICEscrow.abi,
      functionName: "nextTaskId",
    });
    assert.equal(nextTaskAfterDryRun, 1n, "Dry-run must leave 0 tasks on-chain");
    console.log(
      `   [PASS] Default allowWrites=false returned dryRun=true; tasks on-chain=${
        nextTaskAfterDryRun - 1n
      }`
    );

    const prevMainnetEnv = process.env.SIC_MAINNET;
    delete process.env.SIC_MAINNET;
    let mainnetBlocked = false;
    try {
      const mainnetProvider = sicEscrowActionProvider({
        rpcUrl: anvil.rpcUrl,
        escrowAddress: fixture.escrowAddress,
        usdcAddress: fixture.usdcAddress,
        chainId: 8453,
      });
      const cfgAction = findAction(mainnetProvider, "sic_config");
      const res = parseJsonOrValue(await cfgAction.invoke({}));
      if (res?.isError || (typeof res === "string" && /mainnet|SIC_MAINNET/i.test(res))) {
        mainnetBlocked = true;
      }
    } catch (err) {
      assert.match(String(err?.message ?? err), /mainnet|SIC_MAINNET|8453/i);
      mainnetBlocked = true;
    } finally {
      if (prevMainnetEnv !== undefined) process.env.SIC_MAINNET = prevMainnetEnv;
    }
    assert.equal(mainnetBlocked, true, "Base mainnet (8453) must be refused without SIC_MAINNET=true");
    console.log("   [PASS] Chain 8453 (Base mainnet) refused without SIC_MAINNET=true");

    // ------------------------------------------------------------------
    // Step B: Full Two-Agent Open Bounty Settlement
    //         Poster: Coinbase AgentKit SicEscrowActionProvider
    //         Worker: sic-escrow-mcp stdio + LangChain tools
    // ------------------------------------------------------------------
    console.log("\n--- Step B: Open Bounty Settlement (Task #1, 10 USDC) ---");

    const posterProvider = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const quoteRes = parseJsonOrValue(
      await findAction(posterProvider, "sic_quote").invoke({
        amountUsdc: TASK_1_AMOUNT_USDC,
      })
    );
    console.log(
      `   Poster quote (AgentKit): amount=${quoteRes.amountUsdc ?? TASK_1_AMOUNT_USDC} USDC, fee=${
        quoteRes.feeUsdc ?? "0.05"
      } USDC, workerNet=${quoteRes.workerNetUsdc ?? "9.95"} USDC`
    );

    const post1Res = parseJsonOrValue(
      await findAction(posterProvider, "sic_post_task").invoke({
        amountUsdc: TASK_1_AMOUNT_USDC,
        inSeconds: "3600",
        spec: TASK_1_SPEC,
      })
    );
    assert.equal(post1Res?.dryRun, false, "Task #1 post should execute live");
    assert.equal(String(post1Res?.taskId), "1", "Task #1 id should be 1");
    console.log(
      `   Poster posted Task #${post1Res.taskId} (tx: ${post1Res.tx}) — spec: "${TASK_1_SPEC}"`
    );

    // Worker connects over real stdio transport to sic-escrow-mcp
    mcpBridge = await connectSicMcpStdio({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const workerLangChainTools = await createSicLangChainTools({
      mcpClient: mcpBridge.client ?? mcpBridge,
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const listedTasks = parseJsonOrValue(
      await mcpBridge.callTool("sic_list_tasks", {})
    );
    assert.ok(Array.isArray(listedTasks) && listedTasks.length === 1, "Expected 1 open task");
    console.log(
      `   Worker listed tasks via sic-escrow-mcp: count=${listedTasks.length}, id=#${listedTasks[0].id} (${listedTasks[0].status})`
    );

    const readTask1 = parseJsonOrValue(
      await mcpBridge.callTool("sic_read_task", { taskId: "1" })
    );
    assert.equal(readTask1.statusName ?? readTask1.status, "Open");
    console.log(
      `   Worker read Task #1 via sic-escrow-mcp: amount=${readTask1.amountUsdc} USDC, specHash=${readTask1.specHash}`
    );

    const claim1Res = parseJsonOrValue(
      await findTool(workerLangChainTools, "sic_claim").invoke({ taskId: "1" })
    );
    assert.equal(claim1Res?.status, "Assigned");
    console.log(`   Worker claimed Task #1 via LangChain tool (tx: ${claim1Res.tx})`);

    const submit1Res = parseJsonOrValue(
      await findTool(workerLangChainTools, "sic_submit").invoke({
        taskId: "1",
        result: TASK_1_RESULT,
      })
    );
    assert.equal(submit1Res?.status, "Submitted");
    console.log(`   Worker submitted Task #1 result (tx: ${submit1Res.tx})`);

    const expectedResult1Hash = keccak256(toBytes(TASK_1_RESULT));
    const posterRead1 = parseJsonOrValue(
      await findAction(posterProvider, "sic_read_task").invoke({ taskId: "1" })
    );
    assert.equal(
      posterRead1.resultHash?.toLowerCase(),
      expectedResult1Hash.toLowerCase(),
      "On-chain resultHash must match keccak256 of deliverable"
    );
    console.log(`   Poster verified resultHash: ${posterRead1.resultHash}`);

    const accept1Res = parseJsonOrValue(
      await findAction(posterProvider, "sic_accept").invoke({ taskId: "1" })
    );
    assert.equal(accept1Res?.status, "Accepted");
    console.log(`   Poster accepted Task #1 (tx: ${accept1Res.tx})`);

    const balancesAfterTask1 = await fixture.readBalances();
    printBalances("   Balances after Task #1:", balancesAfterTask1);
    assert.equal(balancesAfterTask1.poster, 9_990_000_000n);
    assert.equal(balancesAfterTask1.worker, 9_950_000n);
    assert.equal(balancesAfterTask1.treasury, 50_000n);
    assert.equal(balancesAfterTask1.escrow, 0n);

    // ------------------------------------------------------------------
    // Step C: Direct-Hire postAndAssign Flow (Task #2, 5 USDC)
    // ------------------------------------------------------------------
    console.log("\n--- Step C: Direct-Hire postAndAssign (Task #2, 5 USDC) ---");

    const post2Res = parseJsonOrValue(
      await findAction(posterProvider, "sic_post_task").invoke({
        amountUsdc: TASK_2_AMOUNT_USDC,
        inSeconds: "3600",
        spec: TASK_2_SPEC,
        worker: accounts.worker.address,
      })
    );
    assert.equal(post2Res?.dryRun, false, "Task #2 postAndAssign should execute live");
    assert.equal(String(post2Res?.taskId), "2", "Task #2 id should be 2");
    assert.equal(post2Res?.contractCall, "postAndAssign");
    console.log(
      `   Poster postAndAssign Task #${post2Res.taskId} -> Worker ${accounts.worker.address} (tx: ${post2Res.tx})`
    );

    const submit2Res = parseJsonOrValue(
      await findTool(workerLangChainTools, "sic_submit").invoke({
        taskId: "2",
        result: TASK_2_RESULT,
      })
    );
    assert.equal(submit2Res?.status, "Submitted");
    console.log(`   Worker submitted Task #2 result (tx: ${submit2Res.tx})`);

    const accept2Res = parseJsonOrValue(
      await findAction(posterProvider, "sic_accept").invoke({ taskId: "2" })
    );
    assert.equal(accept2Res?.status, "Accepted");
    console.log(`   Poster accepted Task #2 (tx: ${accept2Res.tx})`);

    const balancesAfterTask2 = await fixture.readBalances();
    printBalances("   Balances after Task #2:", balancesAfterTask2);
    assert.equal(
      balancesAfterTask2.worker - balancesAfterTask1.worker,
      4_975_000n,
      "Worker delta for Task #2 must be +4.975000 USDC"
    );
    assert.equal(
      balancesAfterTask2.treasury - balancesAfterTask1.treasury,
      25_000n,
      "Treasury delta for Task #2 must be +0.025000 USDC"
    );
    assert.equal(balancesAfterTask2.poster, 9_985_000_000n);
    assert.equal(balancesAfterTask2.worker, 14_925_000n);
    assert.equal(balancesAfterTask2.treasury, 75_000n);
    assert.equal(balancesAfterTask2.escrow, 0n);

    console.log(
      `\n   Worker delta Task #2: +${formatUsdc(
        balancesAfterTask2.worker - balancesAfterTask1.worker
      )} USDC`
    );
    console.log(
      `   Treasury delta Task #2: +${formatUsdc(
        balancesAfterTask2.treasury - balancesAfterTask1.treasury
      )} USDC`
    );
    console.log("\n=== Demo completed successfully (0 errors, 0 raw keys printed) ===");
  } catch (err) {
    console.error("Demo failed:", ensureNoRawKeys(err?.stack ?? err, accounts));
    process.exitCode = 1;
  } finally {
    if (mcpBridge) {
      try {
        await mcpBridge.close();
      } catch {
        // ignore close errors during teardown
      }
    }
    if (anvil) {
      await anvil.stop();
    }
  }
}

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntry) {
  await runDemo();
}
