import { createPublicClient, encodeFunctionData, erc20Abi, http, parseEventLogs } from "viem";
import { z } from "zod";
import {
  asAddress,
  createSicClient,
  createSicReader,
  formatUnitsExact,
  hashPayload,
  sicEscrowAbi,
} from "sic-escrow-mcp";
import {
  BASE_MAINNET_CHAIN_ID,
  USDC_DECIMALS,
  createSicSafetyGuard,
  parseUsdcExact,
} from "./safety.mjs";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";

class FallbackActionProvider {
  constructor(name, actionProviders = []) {
    this.name = name;
    this.actionProviders = actionProviders;
  }

  getActions(_walletProvider) {
    return [];
  }

  supportsNetwork(_network) {
    return false;
  }
}

let BaseActionProvider = FallbackActionProvider;
try {
  const agentKitModule = await import("@coinbase/agentkit");
  if (typeof agentKitModule?.ActionProvider === "function") {
    BaseActionProvider = agentKitModule.ActionProvider;
  }
} catch {
  // Node <22.12 without --experimental-require-module hits ERR_REQUIRE_ESM in @coinbase/cdp-sdk -> jose.
  BaseActionProvider = FallbackActionProvider;
}

const PROVIDER_STATE = new WeakMap();

function jsonStringify(value, guard) {
  const raw = JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
  return guard ? guard.scrub(raw) : raw;
}

function parseTaskId(raw) {
  const text = String(raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`taskId must be a positive integer starting at 1 (got "${text}").`);
  }
  return BigInt(text);
}

function parseBps(raw, label = "workerShareBps") {
  if (raw === undefined || raw === null || raw === "") {
    throw new Error(`${label} is required as an integer from 0 to 10000.`);
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be an integer from 0 to 10000 (got "${text}").`);
  }
  const bps = Number(text);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new Error(`${label} must be between 0 and 10000 (got ${text}).`);
  }
  return bps;
}

function requireNonZeroHash(payload, label) {
  if (typeof payload !== "string" || payload.trim().length === 0) {
    throw new Error(`${label} must be a non-empty UTF-8 string or 0x-prefixed bytes32 hash.`);
  }
  const hashed = hashPayload(payload);
  if (hashed === ZERO_BYTES32) {
    throw new Error(`${label} hash cannot be the zero bytes32 hash.`);
  }
  return hashed;
}

function checkWorkerAddress(worker, posterAddress) {
  const checked = asAddress(String(worker).trim(), "worker");
  if (checked === ZERO_ADDRESS) {
    throw new Error("worker cannot be the zero address.");
  }
  if (posterAddress && checked.toLowerCase() === posterAddress.toLowerCase()) {
    throw new Error("Poster cannot be assigned as worker on their own task.");
  }
  return checked;
}

function resolveAmountInput(input) {
  const hasAmount = input.amount !== undefined && input.amount !== null && input.amount !== "";
  const hasAmountUsdc =
    input.amountUsdc !== undefined && input.amountUsdc !== null && input.amountUsdc !== "";
  const hasBase =
    input.amountBaseUnits !== undefined &&
    input.amountBaseUnits !== null &&
    input.amountBaseUnits !== "";

  if (hasAmount && hasAmountUsdc && String(input.amount).trim() !== String(input.amountUsdc).trim()) {
    throw new Error("Provide either amount or amountUsdc (USDC decimal string), not conflicting values.");
  }

  if (hasAmount || hasAmountUsdc) {
    const rawDecimal = hasAmountUsdc ? input.amountUsdc : input.amount;
    const amountBaseUnits = parseUsdcExact(rawDecimal, "amount");
    return {
      amountBaseUnits,
      amountUsdc: formatUnitsExact(amountBaseUnits, USDC_DECIMALS),
      isBaseUnits: false,
    };
  }

  if (hasBase) {
    const text = String(input.amountBaseUnits).trim();
    if (!/^[1-9]\d*$/.test(text)) {
      throw new Error("amountBaseUnits must be a positive integer string.");
    }
    const amountBaseUnits = BigInt(text);
    return {
      amountBaseUnits,
      amountUsdc: formatUnitsExact(amountBaseUnits, USDC_DECIMALS),
      isBaseUnits: true,
    };
  }

  throw new Error('A USDC amount is required (e.g. amount: "2" or "2.5").');
}

function resolveDeadlineInput(input, nowSeconds) {
  const relRaw = input.deadlineSeconds ?? input.inSeconds;
  const absRaw = input.deadlineUnix ?? input.deadline;

  const hasRel = relRaw !== undefined && relRaw !== null && relRaw !== "";
  const hasAbs = absRaw !== undefined && absRaw !== null && absRaw !== "";

  if (hasRel && hasAbs) {
    throw new Error("Provide either deadlineSeconds (relative) or deadlineUnix (absolute), not both.");
  }

  if (hasAbs) {
    const text = String(absRaw).trim();
    if (!/^[1-9]\d*$/.test(text)) {
      throw new Error(`deadlineUnix must be a positive unix timestamp in seconds (got "${text}").`);
    }
    const deadline = BigInt(text);
    if (deadline <= nowSeconds) {
      throw new Error(`deadlineUnix ${deadline} is not in the future (current: ${nowSeconds}).`);
    }
    return { deadline, isRelative: false, relativeSeconds: null };
  }

  const relText = hasRel ? String(relRaw).trim() : "3600";
  if (!/^[1-9]\d*$/.test(relText)) {
    throw new Error(`deadlineSeconds must be a positive integer number of seconds (got "${relText}").`);
  }
  const relativeSeconds = BigInt(relText);
  return {
    deadline: nowSeconds + relativeSeconds,
    isRelative: true,
    relativeSeconds,
  };
}

function serializeTask(task, decimals = USDC_DECIMALS) {
  return {
    id: task.id.toString(),
    taskId: task.id.toString(),
    status: task.statusName,
    statusName: task.statusName,
    statusCode: task.status,
    poster: task.poster,
    worker: task.worker,
    amount: task.amount.toString(),
    amountUsdc: formatUnitsExact(task.amount, decimals),
    feeBpsSnapshot: task.feeBpsSnapshot,
    deadline: task.deadline.toString(),
    deadlineUnixSeconds: task.deadline.toString(),
    postedAt: task.postedAt.toString(),
    submittedAt: task.submittedAt.toString(),
    specHash: task.specHash,
    resultHash: task.resultHash,
    disputeReasonHash: task.disputeReasonHash,
  };
}

async function withSyncedMainnetEnv(guard, fn) {
  const previous = process.env.SIC_MAINNET;
  const needsTempEnable = guard.mainnet && previous !== "true";
  if (needsTempEnable) {
    process.env.SIC_MAINNET = "true";
  }
  try {
    return await fn();
  } finally {
    if (needsTempEnable) {
      if (previous === undefined) {
        delete process.env.SIC_MAINNET;
      } else {
        process.env.SIC_MAINNET = previous;
      }
    }
  }
}

function createWalletProviderSicClient(walletProvider, reader, { escrow, usdc }) {
  const account = asAddress(walletProvider.getAddress(), "walletProvider.address");

  async function sendTx(to, abi, functionName, args) {
    const data = encodeFunctionData({ abi, functionName, args });
    const hash = await walletProvider.sendTransaction({ to, data });
    const receipt = await walletProvider.waitForTransactionReceipt(hash);
    if (receipt && receipt.status && receipt.status !== "success" && receipt.status !== 1) {
      throw new Error(`Transaction reverted: ${hash}`);
    }
    return { hash, receipt };
  }

  async function ensureAllowance(amount) {
    const currentAllowance = await reader.allowanceOf(account);
    if (currentAllowance < amount) {
      if (currentAllowance > 0n) {
        await sendTx(usdc, erc20Abi, "approve", [escrow, 0n]);
      }
      await sendTx(usdc, erc20Abi, "approve", [escrow, amount]);
    }
  }

  function extractPostedTaskId(hash, receipt) {
    const posted = parseEventLogs({
      abi: sicEscrowAbi,
      eventName: "TaskPosted",
      logs: receipt?.logs ?? [],
    });
    const taskId = posted[0]?.args?.taskId;
    if (taskId === undefined) {
      throw new Error(`TaskPosted event missing from transaction ${hash}.`);
    }
    return taskId;
  }

  return {
    ...reader,
    account,
    async postTask(amount, deadline, spec) {
      const specHash = requireNonZeroHash(spec, "spec");
      await ensureAllowance(amount);
      const { hash, receipt } = await sendTx(escrow, sicEscrowAbi, "postTask", [
        amount,
        deadline,
        specHash,
      ]);
      return { hash, taskId: extractPostedTaskId(hash, receipt) };
    },
    async postAndAssign(amount, deadline, spec, worker) {
      const specHash = requireNonZeroHash(spec, "spec");
      const assignee = checkWorkerAddress(worker, account);
      await ensureAllowance(amount);
      const { hash, receipt } = await sendTx(escrow, sicEscrowAbi, "postAndAssign", [
        amount,
        deadline,
        specHash,
        assignee,
      ]);
      return { hash, taskId: extractPostedTaskId(hash, receipt) };
    },
    claimTask: (taskId) => sendTx(escrow, sicEscrowAbi, "claimTask", [taskId]),
    assignWorker: (taskId, worker) =>
      sendTx(escrow, sicEscrowAbi, "assignWorker", [taskId, checkWorkerAddress(worker, account)]),
    submitResult: (taskId, result) =>
      sendTx(escrow, sicEscrowAbi, "submitResult", [taskId, requireNonZeroHash(result, "result")]),
    acceptTask: (taskId) => sendTx(escrow, sicEscrowAbi, "acceptTask", [taskId]),
    disputeTask: (taskId, reason) =>
      sendTx(escrow, sicEscrowAbi, "disputeTask", [taskId, requireNonZeroHash(reason, "reason")]),
    resolveDispute: (taskId, workerShareBps) =>
      sendTx(escrow, sicEscrowAbi, "resolveDispute", [taskId, workerShareBps]),
    refundTask: (taskId) => sendTx(escrow, sicEscrowAbi, "refundTask", [taskId]),
    cancelTask: (taskId) => sendTx(escrow, sicEscrowAbi, "cancelTask", [taskId]),
    finalizeTask: (taskId) => sendTx(escrow, sicEscrowAbi, "finalizeTask", [taskId]),
  };
}

/**
 * Shared builder producing the 15 guarded SIC action definitions
 * (`{ name, description, schema, invoke }`) for both Coinbase AgentKit and LangChain.
 */
export function buildSicActions(config = {}, walletProvider = undefined, existingGuard = undefined) {
  const guard =
    existingGuard ??
    createSicSafetyGuard({
      allowWrites: config.allowWrites,
      mainnet: config.mainnet ?? config.allowMainnet,
      maxTaskUsdc: config.maxTaskUsdc,
      privateKey: config.privateKey,
    });

  function resolveConnectionParams() {
    const rpcUrl =
      config.rpcUrl ??
      config.SIC_RPC_URL ??
      process.env.SIC_RPC_URL ??
      walletProvider?.getPublicClient?.()?.transport?.url ??
      null;
    const rawEscrow =
      config.escrow ??
      config.escrowAddress ??
      config.SIC_ESCROW_ADDRESS ??
      process.env.SIC_ESCROW_ADDRESS ??
      null;
    const rawUsdc =
      config.usdc ??
      config.usdcAddress ??
      config.SIC_USDC_ADDRESS ??
      process.env.SIC_USDC_ADDRESS ??
      null;
    const walletNetwork = walletProvider?.getNetwork?.() ?? null;

    guard.assertChainAllowed({
      chainId: config.chainId ?? walletNetwork?.chainId,
      networkId: config.networkId ?? walletNetwork?.networkId,
      rpcUrl,
    });

    return { rpcUrl, rawEscrow, rawUsdc, walletNetwork };
  }

  function requireAddressesAndRpc() {
    const { rpcUrl, rawEscrow, rawUsdc } = resolveConnectionParams();
    if (!rpcUrl || !rawEscrow || !rawUsdc) {
      throw new Error(
        "Missing SIC connection config: provide rpcUrl (or SIC_RPC_URL), escrowAddress (or SIC_ESCROW_ADDRESS), and usdcAddress (or SIC_USDC_ADDRESS).",
      );
    }
    const escrow = asAddress(rawEscrow, "escrowAddress");
    const usdc = asAddress(rawUsdc, "usdcAddress");
    return { rpcUrl, escrow, usdc };
  }

  async function getReader() {
    const { rpcUrl, escrow, usdc } = requireAddressesAndRpc();
    const reader = await withSyncedMainnetEnv(guard, () =>
      createSicReader({ rpcUrl, escrow, usdc }),
    );
    guard.assertChainAllowed(reader.chainId);
    return { reader, rpcUrl, escrow, usdc };
  }

  async function getWriteClient(privateKey) {
    const { rpcUrl, escrow, usdc } = requireAddressesAndRpc();
    if (privateKey) {
      const client = await withSyncedMainnetEnv(guard, () =>
        createSicClient({ rpcUrl, escrow, usdc, privateKey }),
      );
      guard.assertChainAllowed(client.chainId);
      return { client, rpcUrl, escrow, usdc };
    }
    if (
      walletProvider &&
      typeof walletProvider.sendTransaction === "function" &&
      typeof walletProvider.getAddress === "function" &&
      walletProvider.getAddress()
    ) {
      const { reader } = await getReader();
      const client = createWalletProviderSicClient(walletProvider, reader, { escrow, usdc });
      return { client, rpcUrl, escrow, usdc };
    }
    throw new Error(
      "Cannot broadcast write transaction: provide privateKey (or SIC_PRIVATE_KEY) or an EVM walletProvider.",
    );
  }

  async function getReferenceTimestamp(rpcUrl) {
    const wallNow = BigInt(Math.floor(Date.now() / 1000));
    try {
      const probe = createPublicClient({ transport: http(rpcUrl) });
      const block = await probe.getBlock();
      return block.timestamp > wallNow ? block.timestamp : wallNow;
    } catch {
      return wallNow;
    }
  }

  function resolveKnownSigner() {
    if (guard.signerAddress) return guard.signerAddress;
    const wpAddr = walletProvider?.getAddress?.();
    return wpAddr || null;
  }

  function defineAction(name, description, schema, handler) {
    return {
      name,
      description,
      schema,
      invoke: async (rawArgs = {}) => {
        try {
          const parsed = schema.parse(rawArgs ?? {});
          const output = await handler(parsed);
          return jsonStringify(output, guard);
        } catch (error) {
          throw guard.scrubError(error);
        }
      },
    };
  }

  const amountSchemaFields = {
    amount: z
      .union([z.string(), z.number()])
      .optional()
      .describe('USDC decimal amount string such as "10" or "10.5" (6 decimals).'),
    amountUsdc: z
      .union([z.string(), z.number()])
      .optional()
      .describe('Alias for amount: USDC decimal string such as "10" or "10.5".'),
    amountBaseUnits: z
      .union([z.string(), z.number()])
      .optional()
      .describe("Optional exact amount in 6-decimal USDC base units (e.g. 1000000 = 1 USDC)."),
  };

  const taskIdSchemaField = {
    taskId: z
      .union([z.string(), z.number()])
      .describe("SIC task ID (positive integer starting at 1)."),
  };

  return [
    defineAction(
      "sic_config",
      "Read SIC escrow contract configuration (chainId, escrow, USDC, feeBps, caps, pause state, totalEscrowed) and local safety guard settings.",
      z.object({}),
      async () =>
        guard.guardRead(async () => {
          const { reader } = await getReader();
          const [cfg, decimals, symbol] = await Promise.all([
            reader.readConfig(),
            reader.decimals(),
            reader.symbol(),
          ]);
          return {
            chainId: cfg.chainId,
            escrow: cfg.escrow,
            usdc: cfg.usdc,
            symbol,
            decimals,
            version: cfg.version,
            feeRecipient: cfg.feeRecipient,
            arbiter: cfg.arbiter,
            feeBps: cfg.feeBps,
            maxFeeBps: cfg.maxFeeBps,
            reviewWindow: cfg.reviewWindow.toString(),
            newTasksPaused: cfg.newTasksPaused,
            nextTaskId: cfg.nextTaskId.toString(),
            totalEscrowed: cfg.totalEscrowed.toString(),
            totalEscrowedUsdc: formatUnitsExact(cfg.totalEscrowed, decimals),
            maxTaskAmount: cfg.maxTaskAmount.toString(),
            maxTaskAmountUsdc: formatUnitsExact(cfg.maxTaskAmount, decimals),
            maxTotalEscrowed: cfg.maxTotalEscrowed.toString(),
            maxTotalEscrowedUsdc: formatUnitsExact(cfg.maxTotalEscrowed, decimals),
            mainnetEnabled: cfg.mainnetEnabled,
            writesEnabled: guard.allowWrites,
            mainnetAllowed: guard.mainnet,
            maxTaskUsdc: guard.maxTaskUsdc,
            signer: resolveKnownSigner(),
            audited: false,
          };
        }),
    ),

    defineAction(
      "sic_quote",
      "Quote the SIC protocol fee and net worker payout for a USDC task amount without locking funds.",
      z.object(amountSchemaFields),
      async (input) =>
        guard.guardRead(async () => {
          const { amountBaseUnits } = resolveAmountInput(input);
          const { reader } = await getReader();
          const [decimals, symbol, quote, cfg] = await Promise.all([
            reader.decimals(),
            reader.symbol(),
            reader.quoteFee(amountBaseUnits),
            reader.readConfig(),
          ]);
          return {
            amount: amountBaseUnits.toString(),
            amountUsdc: formatUnitsExact(amountBaseUnits, decimals),
            symbol,
            feeBps: cfg.feeBps,
            fee: quote.fee.toString(),
            feeUsdc: formatUnitsExact(quote.fee, decimals),
            workerNet: quote.workerNet.toString(),
            workerNetUsdc: formatUnitsExact(quote.workerNet, decimals),
            withinSpendCap: amountBaseUnits <= guard.maxTaskBaseUnits,
            withinTaskCap: amountBaseUnits <= cfg.maxTaskAmount,
          };
        }),
    ),

    defineAction(
      "sic_list_tasks",
      "List tasks from the SIC escrow contract (1 to nextTaskId - 1) with status, poster, worker, and USDC amounts.",
      z.object({
        status: z
          .string()
          .optional()
          .describe("Optional status filter (e.g. Open, Assigned, Submitted, Accepted, Disputed)."),
      }),
      async (input) =>
        guard.guardRead(async () => {
          const { reader } = await getReader();
          const [tasks, decimals] = await Promise.all([reader.listTasks(), reader.decimals()]);
          const statusFilter = input.status?.trim().toLowerCase();
          const filtered = statusFilter
            ? tasks.filter((t) => t.statusName.toLowerCase() === statusFilter)
            : tasks;
          const serialized = filtered.map((t) => serializeTask(t, decimals));
          return {
            count: serialized.length,
            tasks: serialized,
          };
        }),
    ),

    defineAction(
      "sic_read_task",
      "Read full on-chain details of a single SIC task by taskId.",
      z.object(taskIdSchemaField),
      async (input) =>
        guard.guardRead(async () => {
          const taskId = parseTaskId(input.taskId);
          const { reader } = await getReader();
          const [task, decimals] = await Promise.all([reader.readTask(taskId), reader.decimals()]);
          return serializeTask(task, decimals);
        }),
    ),

    defineAction(
      "sic_post_task",
      "Post a new USDC-escrowed task to SIC (or atomically hire a specific worker via postAndAssign when worker is provided). Enforces maxTaskUsdc spend cap and dry-run default.",
      z.object({
        ...amountSchemaFields,
        spec: z
          .string()
          .min(1)
          .describe("Task specification text (keccak256 hashed on-chain) or 0x bytes32 hash."),
        deadlineSeconds: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Seconds from now until task deadline (default 3600)."),
        inSeconds: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Alias for deadlineSeconds."),
        deadlineUnix: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Absolute Unix timestamp in seconds for task deadline."),
        deadline: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Alias for deadlineUnix."),
        worker: z
          .string()
          .optional()
          .describe("Optional 0x worker address for atomic postAndAssign."),
      }),
      async (input) => {
        const { rawEscrow, rawUsdc } = resolveConnectionParams();
        const parsedAmount = resolveAmountInput(input);
        const { amountBaseUnits, amountUsdc } = parsedAmount.isBaseUnits
          ? guard.assertSpendCap(parsedAmount.amountBaseUnits, { isBaseUnits: true })
          : guard.assertSpendCap(parsedAmount.amountUsdc);

        const specHash = requireNonZeroHash(input.spec, "spec");
        const knownSigner = resolveKnownSigner();
        const checkedWorker =
          input.worker !== undefined && input.worker !== null && String(input.worker).trim() !== ""
            ? checkWorkerAddress(input.worker, knownSigner)
            : null;

        const wallNow = BigInt(Math.floor(Date.now() / 1000));
        const deadlineInfo = resolveDeadlineInput(input, wallNow);

        const preview = {
          contractCall: checkedWorker ? "postAndAssign" : "postTask",
          escrow: rawEscrow ?? null,
          usdc: rawUsdc ?? null,
          amount: amountBaseUnits.toString(),
          amountUsdc,
          deadlineUnix: deadlineInfo.deadline.toString(),
          spec: input.spec,
          specHash,
          worker: checkedWorker,
        };

        return guard.guardWrite("sic_post_task", preview, async ({ privateKey }) => {
          const { client, rpcUrl } = await getWriteClient(privateKey);
          const cfg = await client.readConfig();
          if (amountBaseUnits > cfg.maxTaskAmount) {
            throw new Error(
              `On-chain maxTaskAmount is ${formatUnitsExact(cfg.maxTaskAmount, USDC_DECIMALS)} USDC (${cfg.maxTaskAmount} base units).`,
            );
          }
          if (cfg.totalEscrowed + amountBaseUnits > cfg.maxTotalEscrowed) {
            throw new Error(
              `On-chain TVL cap exceeded: locked=${cfg.totalEscrowed}, maxTotalEscrowed=${cfg.maxTotalEscrowed}.`,
            );
          }
          const signerBalance = await client.balanceOf(client.account);
          if (signerBalance < amountBaseUnits) {
            throw new Error(
              `Insufficient USDC balance for ${client.account}: holds ${formatUnitsExact(signerBalance, USDC_DECIMALS)} USDC, needs ${amountUsdc} USDC.`,
            );
          }

          let finalDeadline = deadlineInfo.deadline;
          if (deadlineInfo.isRelative && deadlineInfo.relativeSeconds !== null) {
            const refNow = await getReferenceTimestamp(rpcUrl);
            finalDeadline = refNow + deadlineInfo.relativeSeconds;
          }

          const sent = checkedWorker
            ? await client.postAndAssign(amountBaseUnits, finalDeadline, input.spec, checkedWorker)
            : await client.postTask(amountBaseUnits, finalDeadline, input.spec);

          const task = await client.readTask(sent.taskId);
          return {
            dryRun: false,
            action: "sic_post_task",
            contractCall: preview.contractCall,
            taskId: sent.taskId.toString(),
            tx: sent.hash,
            txHash: sent.hash,
            status: task.statusName,
            poster: task.poster,
            worker: task.worker,
            amount: amountBaseUnits.toString(),
            amountUsdc,
            deadlineUnix: finalDeadline.toString(),
            specHash: task.specHash,
          };
        });
      },
    ),

    defineAction(
      "sic_assign_worker",
      "Assign a specific worker address to an unclaimed Open task (poster only).",
      z.object({
        ...taskIdSchemaField,
        worker: z.string().describe("Worker 0x address."),
      }),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const checkedWorker = checkWorkerAddress(input.worker, resolveKnownSigner());
        const preview = {
          contractCall: "assignWorker",
          taskId: taskId.toString(),
          worker: checkedWorker,
        };
        return guard.guardWrite("sic_assign_worker", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.assignWorker(taskId, checkedWorker);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_assign_worker",
            taskId: taskId.toString(),
            worker: task.worker,
            status: task.statusName,
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_claim",
      "Claim an Open SIC task as the connected worker agent.",
      z.object(taskIdSchemaField),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const preview = {
          contractCall: "claimTask",
          taskId: taskId.toString(),
        };
        return guard.guardWrite("sic_claim", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.claimTask(taskId);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_claim",
            taskId: taskId.toString(),
            worker: task.worker,
            status: task.statusName,
            amount: task.amount.toString(),
            amountUsdc: formatUnitsExact(task.amount, USDC_DECIMALS),
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_submit",
      "Submit a deliverable text or bytes32 hash for an Assigned SIC task before its deadline (worker only).",
      z.object({
        ...taskIdSchemaField,
        result: z
          .string()
          .min(1)
          .describe("Result text (keccak256 hashed on-chain) or 0x bytes32 hash."),
      }),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const resultHash = requireNonZeroHash(input.result, "result");
        const preview = {
          contractCall: "submitResult",
          taskId: taskId.toString(),
          result: input.result,
          resultHash,
        };
        return guard.guardWrite("sic_submit", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.submitResult(taskId, input.result);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_submit",
            taskId: taskId.toString(),
            status: task.statusName,
            resultHash: task.resultHash,
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_accept",
      "Accept a Submitted task as the poster, releasing USDC minus the snapshotted protocol fee to the worker.",
      z.object(taskIdSchemaField),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const preview = {
          contractCall: "acceptTask",
          taskId: taskId.toString(),
        };
        return guard.guardWrite("sic_accept", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.acceptTask(taskId);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_accept",
            taskId: taskId.toString(),
            status: task.statusName,
            worker: task.worker,
            amount: task.amount.toString(),
            amountUsdc: formatUnitsExact(task.amount, USDC_DECIMALS),
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_cancel",
      "Cancel an unclaimed Open task and return full escrowed USDC to the poster with zero fee.",
      z.object(taskIdSchemaField),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const preview = {
          contractCall: "cancelTask",
          taskId: taskId.toString(),
        };
        return guard.guardWrite("sic_cancel", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.cancelTask(taskId);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_cancel",
            taskId: taskId.toString(),
            status: task.statusName,
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_refund",
      "Refund full escrowed USDC to the poster after the task deadline passes without a submission.",
      z.object(taskIdSchemaField),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const preview = {
          contractCall: "refundTask",
          taskId: taskId.toString(),
        };
        return guard.guardWrite("sic_refund", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.refundTask(taskId);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_refund",
            taskId: taskId.toString(),
            status: task.statusName,
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_dispute",
      "Open an on-chain dispute during the review window on a Submitted task (poster or worker).",
      z.object({
        ...taskIdSchemaField,
        reason: z
          .string()
          .min(1)
          .describe("Dispute reason text (keccak256 hashed on-chain) or 0x bytes32 hash."),
      }),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const reasonHash = requireNonZeroHash(input.reason, "reason");
        const preview = {
          contractCall: "disputeTask",
          taskId: taskId.toString(),
          reason: input.reason,
          reasonHash,
        };
        return guard.guardWrite("sic_dispute", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.disputeTask(taskId, input.reason);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_dispute",
            taskId: taskId.toString(),
            status: task.statusName,
            disputeReasonHash: task.disputeReasonHash,
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_preview_resolve",
      "Read-only preview of a dispute resolution split (worker gross/net, protocol fee, and poster refund) for a given workerShareBps (0-10000).",
      z.object({
        ...taskIdSchemaField,
        workerBps: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Worker gross share in basis points (0 to 10000)."),
        workerShareBps: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Alias for workerBps (0 to 10000)."),
      }),
      async (input) =>
        guard.guardRead(async () => {
          const taskId = parseTaskId(input.taskId);
          const bps = parseBps(input.workerBps ?? input.workerShareBps, "workerBps");
          const { reader } = await getReader();
          const [split, decimals, symbol] = await Promise.all([
            reader.previewResolve(taskId, bps),
            reader.decimals(),
            reader.symbol(),
          ]);
          return {
            taskId: taskId.toString(),
            workerBps: bps.toString(),
            workerShareBps: bps,
            workerGross: split.workerGross.toString(),
            workerGrossUsdc: formatUnitsExact(split.workerGross, decimals),
            fee: split.fee.toString(),
            feeUsdc: formatUnitsExact(split.fee, decimals),
            workerNet: split.workerNet.toString(),
            workerNetUsdc: formatUnitsExact(split.workerNet, decimals),
            posterRefund: split.posterRefund.toString(),
            posterRefundUsdc: formatUnitsExact(split.posterRefund, decimals),
            symbol,
          };
        }),
    ),

    defineAction(
      "sic_resolve",
      "Resolve a Disputed task as the arbiter, splitting funds according to workerShareBps (0-10000).",
      z.object({
        ...taskIdSchemaField,
        workerShareBps: z
          .union([z.number(), z.string()])
          .optional()
          .describe("Worker gross share in basis points (0 to 10000)."),
        workerBps: z
          .union([z.number(), z.string()])
          .optional()
          .describe("Alias for workerShareBps (0 to 10000)."),
      }),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const bps = parseBps(input.workerShareBps ?? input.workerBps, "workerShareBps");
        const preview = {
          contractCall: "resolveDispute",
          taskId: taskId.toString(),
          workerShareBps: bps,
        };
        return guard.guardWrite("sic_resolve", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.resolveDispute(taskId, bps);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_resolve",
            taskId: taskId.toString(),
            workerShareBps: bps,
            status: task.statusName,
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),

    defineAction(
      "sic_finalize",
      "Permissionlessly finalize a Submitted task after the review window expires, paying the worker.",
      z.object(taskIdSchemaField),
      async (input) => {
        resolveConnectionParams();
        const taskId = parseTaskId(input.taskId);
        const preview = {
          contractCall: "finalizeTask",
          taskId: taskId.toString(),
        };
        return guard.guardWrite("sic_finalize", preview, async ({ privateKey }) => {
          const { client } = await getWriteClient(privateKey);
          const sent = await client.finalizeTask(taskId);
          const task = await client.readTask(taskId);
          return {
            dryRun: false,
            action: "sic_finalize",
            taskId: taskId.toString(),
            status: task.statusName,
            worker: task.worker,
            amount: task.amount.toString(),
            amountUsdc: formatUnitsExact(task.amount, USDC_DECIMALS),
            tx: sent.hash,
            txHash: sent.hash,
          };
        });
      },
    ),
  ];
}

/**
 * Coinbase AgentKit ActionProvider exposing the 15 guarded SIC Escrow actions.
 */
export class SicEscrowActionProvider extends BaseActionProvider {
  constructor(config = {}) {
    super("sic-escrow", []);
    const guard = createSicSafetyGuard({
      allowWrites: config.allowWrites,
      mainnet: config.mainnet ?? config.allowMainnet,
      maxTaskUsdc: config.maxTaskUsdc,
      privateKey: config.privateKey,
    });

    // Store sanitized non-secret config in WeakMap; privateKey lives solely inside guard's WeakMap.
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

    PROVIDER_STATE.set(this, { safeConfig, guard });
  }

  get guard() {
    return PROVIDER_STATE.get(this).guard;
  }

  getActions(walletProvider) {
    const { safeConfig, guard } = PROVIDER_STATE.get(this);
    return buildSicActions(safeConfig, walletProvider, guard);
  }

  supportsNetwork(network) {
    if (!network || network.protocolFamily !== "evm") {
      return false;
    }
    const { guard } = PROVIDER_STATE.get(this);
    const rawChainId = network.chainId !== undefined ? Number(network.chainId) : null;
    const netId = typeof network.networkId === "string" ? network.networkId.toLowerCase() : "";

    if (rawChainId === BASE_MAINNET_CHAIN_ID || netId === "base-mainnet") {
      return guard.mainnet;
    }
    if (
      rawChainId === 31337 ||
      rawChainId === 1337 ||
      rawChainId === 84532 ||
      netId === "base-sepolia"
    ) {
      return true;
    }
    if (rawChainId === null && !netId) {
      return true;
    }
    return false;
  }

  toJSON() {
    const { safeConfig, guard } = PROVIDER_STATE.get(this);
    return {
      name: this.name,
      rpcUrl: safeConfig.rpcUrl ?? null,
      escrow: safeConfig.escrow ?? null,
      usdc: safeConfig.usdc ?? null,
      guard: guard.toJSON(),
    };
  }

  [INSPECT_CUSTOM]() {
    return this.toJSON();
  }
}

export function sicEscrowActionProvider(config = {}) {
  return new SicEscrowActionProvider(config);
}
