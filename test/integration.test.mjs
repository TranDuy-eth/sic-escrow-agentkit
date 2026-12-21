import assert from "node:assert/strict";
import test, { after, before, describe } from "node:test";
import util from "node:util";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { keccak256, toBytes } from "viem";
import {
  SicEscrowActionProvider,
  connectSicMcpStdio,
  createSicLangChainTools,
  sicEscrowActionProvider,
} from "../src/index.mjs";
import {
  deploySicFixture,
  deriveAnvilAccounts,
  formatUsdc,
  startAnvilInstance,
} from "../scripts/anvil-demo.mjs";

function parseOutput(raw) {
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

function getAction(provider, name) {
  const found = provider.getActions().find((a) => a.name === name);
  assert.ok(found, `Expected AgentKit action "${name}" to exist`);
  return found;
}

function getTool(tools, name) {
  const found = tools.find((t) => t.name === name);
  assert.ok(found, `Expected LangChain tool "${name}" to exist`);
  return found;
}

describe("sic-escrow-agentkit integration suite", () => {
  const accounts = deriveAnvilAccounts();
  let anvil;
  let fixture;

  before(async () => {
    anvil = await startAnvilInstance();
    fixture = await deploySicFixture(anvil.rpcUrl, accounts);
  });

  after(async () => {
    if (anvil) {
      await anvil.stop();
    }
  });

  test("AgentKit provider exposes expected actions and supportsNetwork()", () => {
    const provider = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
    });

    assert.ok(
      provider instanceof SicEscrowActionProvider,
      "Factory should return a SicEscrowActionProvider instance"
    );

    const actionNames = provider.getActions().map((a) => a.name);
    for (const required of [
      "sic_config",
      "sic_quote",
      "sic_list_tasks",
      "sic_read_task",
      "sic_post_task",
      "sic_claim",
      "sic_submit",
      "sic_accept",
      "sic_refund",
      "sic_cancel",
    ]) {
      assert.ok(
        actionNames.includes(required),
        `Missing required action "${required}" (found: ${actionNames.join(", ")})`
      );
    }

    assert.equal(
      provider.supportsNetwork({ protocolFamily: "evm", networkId: "base-sepolia" }),
      true
    );
    assert.equal(
      provider.supportsNetwork({ protocolFamily: "evm", chainId: "31337" }),
      true
    );
    assert.equal(
      provider.supportsNetwork({ protocolFamily: "evm", chainId: "84532" }),
      true
    );
    assert.equal(
      provider.supportsNetwork({ protocolFamily: "evm", networkId: "base-mainnet" }),
      false
    );
    assert.equal(
      provider.supportsNetwork({ protocolFamily: "evm", chainId: "8453" }),
      false
    );
    assert.equal(
      provider.supportsNetwork({ protocolFamily: "svm", networkId: "solana-mainnet" }),
      false
    );
    assert.equal(
      provider.supportsNetwork({ networkId: "base-sepolia" }),
      false
    );
  });

  test("Key redaction holds across JSON.stringify, util.inspect, and errors", async () => {
    const testKey = accounts.poster.privateKey;
    const bareKey = testKey.replace(/^0x/i, "");

    const provider = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: testKey,
      allowWrites: false,
    });

    const serialized = JSON.stringify(provider);
    const inspected = util.inspect(provider, { depth: 6, showHidden: true });
    assert.equal(
      serialized.toLowerCase().includes(bareKey.toLowerCase()),
      false,
      "JSON.stringify(provider) must never expose private key"
    );
    assert.equal(
      inspected.toLowerCase().includes(bareKey.toLowerCase()),
      false,
      "util.inspect(provider) must never expose private key"
    );

    const cfgText = String(await getAction(provider, "sic_config").invoke({}));
    assert.equal(
      cfgText.toLowerCase().includes(bareKey.toLowerCase()),
      false,
      "sic_config output must never expose private key"
    );

    // Force an RPC error with an unreachable endpoint and assert scrubError redacts the private key
    const brokenProvider = sicEscrowActionProvider({
      rpcUrl: "http://127.0.0.1:1",
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: testKey,
      allowWrites: false,
    });
    let rpcErrorCaught = false;
    try {
      await getAction(brokenProvider, "sic_read_task").invoke({ taskId: "1" });
    } catch (err) {
      rpcErrorCaught = true;
      const errText = `${err?.message ?? ""}\n${err?.stack ?? ""}`;
      assert.equal(
        errText.toLowerCase().includes(bareKey.toLowerCase()),
        false,
        "Error message/stack must never expose private key"
      );
    }
    assert.equal(
      rpcErrorCaught,
      true,
      "Expected unreachable RPC to throw a scrubbed error"
    );
  });

  test("Refuses Base mainnet (chainId 8453) without SIC_MAINNET=true", async () => {
    const prev = process.env.SIC_MAINNET;
    delete process.env.SIC_MAINNET;
    try {
      let refused = false;
      try {
        const mainnetProvider = sicEscrowActionProvider({
          rpcUrl: anvil.rpcUrl,
          escrowAddress: fixture.escrowAddress,
          usdcAddress: fixture.usdcAddress,
          chainId: 8453,
        });
        const out = parseOutput(
          await getAction(mainnetProvider, "sic_config").invoke({})
        );
        if (
          out?.isError ||
          (typeof out === "string" && /mainnet|SIC_MAINNET|8453/i.test(out))
        ) {
          refused = true;
        }
      } catch (err) {
        assert.match(String(err?.message ?? err), /mainnet|SIC_MAINNET|8453/i);
        refused = true;
      }
      assert.equal(
        refused,
        true,
        "Expected Base mainnet to be refused when SIC_MAINNET is unset"
      );
    } finally {
      if (prev !== undefined) process.env.SIC_MAINNET = prev;
    }
  });

  test("Default allowWrites=false returns dryRun:true and creates 0 tasks", async () => {
    const provider = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
    });

    const out = parseOutput(
      await getAction(provider, "sic_post_task").invoke({
        amountUsdc: "2",
        inSeconds: "3600",
        spec: "Dry-run test task",
      })
    );
    assert.equal(out?.dryRun, true);
    assert.equal(out?.action, "sic_post_task");
    assert.equal(provider.guard.allowWrites, false);

    const nextId = await fixture.publicClient.readContract({
      address: fixture.escrowAddress,
      abi: fixture.artifacts.SICEscrow.abi,
      functionName: "nextTaskId",
    });
    assert.equal(nextId, 1n, "No task should have been created on-chain");
  });

  test("Enforces maxTaskUsdc spend cap", async () => {
    const provider = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "5",
    });

    let blocked = false;
    try {
      const out = parseOutput(
        await getAction(provider, "sic_post_task").invoke({
          amountUsdc: "10",
          inSeconds: "3600",
          spec: "Should exceed maxTaskUsdc cap",
        })
      );
      if (
        out?.isError ||
        (typeof out === "string" && /cap|limit|MAX_TASK_USDC|Refusing/i.test(out))
      ) {
        blocked = true;
      }
    } catch (err) {
      assert.match(String(err?.message ?? err), /cap|limit|MAX_TASK_USDC|Refusing/i);
      blocked = true;
    }
    assert.equal(blocked, true, "Task above maxTaskUsdc must be refused");
  });

  test("LangChain tools return valid DynamicStructuredTool instances and schemas", async () => {
    const tools = await createSicLangChainTools({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: false,
      maxTaskUsdc: "5",
    });

    assert.ok(Array.isArray(tools) && tools.length >= 10);
    for (const tool of tools) {
      assert.ok(
        tool instanceof DynamicStructuredTool,
        `Tool ${tool.name} should be a DynamicStructuredTool`
      );
      assert.equal(typeof tool.name, "string");
      assert.ok(tool.description.length > 0);
      assert.ok(tool.schema && typeof tool.schema.safeParse === "function");
    }

    const quote = parseOutput(
      await getTool(tools, "sic_quote").invoke({ amountUsdc: "10" })
    );
    assert.equal(quote.feeUsdc, "0.050000");
    assert.equal(quote.workerNetUsdc, "9.950000");
  });

  test("connectSicMcpStdio talks to sic-escrow-mcp over stdio", async () => {
    const bridge = await connectSicMcpStdio({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      allowWrites: false,
    });
    try {
      const config = parseOutput(await bridge.callTool("sic_config", {}));
      assert.equal(Number(config.chainId), 31337);
      assert.equal(Number(config.feeBps), 50);
      assert.equal(config.writesEnabled, false);

      const tasks = parseOutput(await bridge.callTool("sic_list_tasks", {}));
      assert.ok(Array.isArray(tasks));
      assert.equal(tasks.length, 0);
    } finally {
      await bridge.close();
    }
  });

  test("Full E2E settlement, cancel, and refund flows on local Anvil", async () => {
    const poster = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const workerBridge = await connectSicMcpStdio({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    try {
      const workerTools = await createSicLangChainTools({
        mcpClient: workerBridge.client ?? workerBridge,
        rpcUrl: anvil.rpcUrl,
        escrowAddress: fixture.escrowAddress,
        usdcAddress: fixture.usdcAddress,
        privateKey: accounts.worker.privateKey,
        allowWrites: true,
        maxTaskUsdc: "25",
      });

      const startBal = await fixture.readBalances();

      // --- 1. Full Open Bounty Settlement (10 USDC) ---
      const spec = "Integration test open bounty";
      const result = "Integration test deliverable payload";
      const post1 = parseOutput(
        await getAction(poster, "sic_post_task").invoke({
          amountUsdc: "10",
          inSeconds: "3600",
          spec,
        })
      );
      assert.equal(post1.dryRun, false);
      const taskId1 = String(post1.taskId);

      const claimed = parseOutput(
        await getTool(workerTools, "sic_claim").invoke({ taskId: taskId1 })
      );
      assert.equal(claimed.status, "Assigned");

      const submitted = parseOutput(
        await getTool(workerTools, "sic_submit").invoke({
          taskId: taskId1,
          result,
        })
      );
      assert.equal(submitted.status, "Submitted");

      const read1 = parseOutput(
        await getAction(poster, "sic_read_task").invoke({ taskId: taskId1 })
      );
      assert.equal(
        read1.resultHash.toLowerCase(),
        keccak256(toBytes(result)).toLowerCase()
      );

      const accepted = parseOutput(
        await getAction(poster, "sic_accept").invoke({ taskId: taskId1 })
      );
      assert.equal(accepted.status, "Accepted");

      const afterSettle = await fixture.readBalances();
      assert.equal(startBal.poster - afterSettle.poster, 10_000_000n);
      assert.equal(afterSettle.worker - startBal.worker, 9_950_000n);
      assert.equal(afterSettle.treasury - startBal.treasury, 50_000n);
      assert.equal(afterSettle.escrow, 0n);

      // --- 2. Cancel Flow (unclaimed task, 3 USDC, zero fee) ---
      const postCancel = parseOutput(
        await getAction(poster, "sic_post_task").invoke({
          amountUsdc: "3",
          inSeconds: "3600",
          spec: "Task to cancel",
        })
      );
      const cancelId = String(postCancel.taskId);
      const midCancel = await fixture.readBalances();
      assert.equal(midCancel.escrow, 3_000_000n);

      const cancelled = parseOutput(
        await getAction(poster, "sic_cancel").invoke({ taskId: cancelId })
      );
      assert.equal(cancelled.status, "Cancelled");
      const afterCancel = await fixture.readBalances();
      assert.equal(
        formatUsdc(afterCancel.poster),
        formatUsdc(afterSettle.poster)
      );
      assert.equal(afterCancel.escrow, 0n);

      // --- 3. Refund Flow (after deadline, no submission, 4 USDC, zero fee) ---
      const latestBlock = await fixture.publicClient.getBlock();
      const shortDeadline = String(latestBlock.timestamp + 120n);
      const postRefund = parseOutput(
        await getAction(poster, "sic_post_task").invoke({
          amountUsdc: "4",
          deadline: shortDeadline,
          spec: "Task to expire and refund",
          worker: accounts.worker.address,
        })
      );
      const refundId = String(postRefund.taskId);
      assert.equal(postRefund.contractCall, "postAndAssign");

      // Advance Anvil chain clock past deadline
      await fixture.publicClient.request({
        method: "evm_increaseTime",
        params: [300],
      });
      await fixture.publicClient.request({
        method: "evm_mine",
        params: [],
      });

      const refunded = parseOutput(
        await getAction(poster, "sic_refund").invoke({ taskId: refundId })
      );
      assert.equal(refunded.status, "Refunded");
      const afterRefund = await fixture.readBalances();
      assert.equal(
        formatUsdc(afterRefund.poster),
        formatUsdc(afterSettle.poster)
      );
      assert.equal(afterRefund.escrow, 0n);
    } finally {
      await workerBridge.close();
    }
  });

  test("Rejects unauthorized non-poster accept (NotPoster guard)", async () => {
    const poster = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });
    const worker = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const startBal = await fixture.readBalances();
    const post = parseOutput(
      await getAction(poster, "sic_post_task").invoke({
        amountUsdc: "2",
        inSeconds: "3600",
        spec: "Role guard test task",
      })
    );
    const taskId = String(post.taskId);
    await getAction(worker, "sic_claim").invoke({ taskId });
    await getAction(worker, "sic_submit").invoke({ taskId, result: "Deliverable awaiting poster review" });

    // Worker tries to self-accept -> must revert with NotPoster
    await assert.rejects(
      async () => getAction(worker, "sic_accept").invoke({ taskId }),
      /NotPoster|not the poster|revert/i
    );

    const midTask = parseOutput(await getAction(poster, "sic_read_task").invoke({ taskId }));
    assert.equal(midTask.status, "Submitted");
    const midBal = await fixture.readBalances();
    assert.equal(midBal.worker, startBal.worker);

    // Poster cleanly accepts
    const accepted = parseOutput(await getAction(poster, "sic_accept").invoke({ taskId }));
    assert.equal(accepted.status, "Accepted");
    const endBal = await fixture.readBalances();
    assert.equal(endBal.worker - startBal.worker, 1_990_000n);
    assert.equal(endBal.treasury - startBal.treasury, 10_000n);
    assert.equal(endBal.escrow, 0n);
  });

  test("Dispute and 0% arbiter resolution refunds poster with zero protocol fee", async () => {
    const poster = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });
    const worker = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });
    const arbiter = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.arbiter.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const startBal = await fixture.readBalances();
    const post = parseOutput(
      await getAction(poster, "sic_post_task").invoke({
        amountUsdc: "4",
        inSeconds: "3600",
        spec: "Task disputed with invalid submission",
      })
    );
    const taskId = String(post.taskId);
    await getAction(worker, "sic_claim").invoke({ taskId });
    await getAction(worker, "sic_submit").invoke({ taskId, result: "Incorrect output" });

    const disputed = parseOutput(
      await getAction(poster, "sic_dispute").invoke({ taskId, reason: "Output failed verification" })
    );
    assert.equal(disputed.status, "Disputed");

    const preview = parseOutput(
      await getAction(arbiter, "sic_preview_resolve").invoke({ taskId, workerShareBps: "0" })
    );
    assert.equal(preview.workerShareBps, 0);

    const resolved = parseOutput(
      await getAction(arbiter, "sic_resolve").invoke({ taskId, workerShareBps: "0" })
    );
    assert.equal(resolved.status, "Refunded");

    const endBal = await fixture.readBalances();
    assert.equal(endBal.poster, startBal.poster);
    assert.equal(endBal.worker, startBal.worker);
    assert.equal(endBal.treasury, startBal.treasury);
    assert.equal(endBal.escrow, 0n);
  });

  test("Dispute 50/50 split charges 0.50% fee strictly on worker share", async () => {
    const poster = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });
    const worker = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });
    const arbiter = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.arbiter.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const startBal = await fixture.readBalances();
    const post = parseOutput(
      await getAction(poster, "sic_post_task").invoke({
        amountUsdc: "6",
        inSeconds: "3600",
        spec: "Partial delivery dispute split test",
      })
    );
    const taskId = String(post.taskId);
    await getAction(worker, "sic_claim").invoke({ taskId });
    await getAction(worker, "sic_submit").invoke({ taskId, result: "Half deliverable" });
    await getAction(worker, "sic_dispute").invoke({ taskId, reason: "Requesting 50/50 split" });

    const resolved = parseOutput(
      await getAction(arbiter, "sic_resolve").invoke({ taskId, workerShareBps: "5000" })
    );
    assert.equal(resolved.status, "Resolved");

    const endBal = await fixture.readBalances();
    assert.equal(startBal.poster - endBal.poster, 3_000_000n);
    assert.equal(endBal.worker - startBal.worker, 2_985_000n);
    assert.equal(endBal.treasury - startBal.treasury, 15_000n);
    assert.equal(endBal.escrow, 0n);
  });

  test("Permissionless sic_finalize settles after reviewWindow expires", async () => {
    const poster = sicEscrowActionProvider({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.poster.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });
    const workerTools = await createSicLangChainTools({
      rpcUrl: anvil.rpcUrl,
      escrowAddress: fixture.escrowAddress,
      usdcAddress: fixture.usdcAddress,
      privateKey: accounts.worker.privateKey,
      allowWrites: true,
      maxTaskUsdc: "25",
    });

    const startBal = await fixture.readBalances();
    const post = parseOutput(
      await getAction(poster, "sic_post_task").invoke({
        amountUsdc: "2",
        inSeconds: "3600",
        spec: "Finalize after reviewWindow test",
      })
    );
    const taskId = String(post.taskId);
    await getTool(workerTools, "sic_claim").invoke({ taskId });
    await getTool(workerTools, "sic_submit").invoke({ taskId, result: "Final deliverable" });

    // Advance Anvil chain clock past 3-day reviewWindow (259200s)
    await fixture.publicClient.request({ method: "evm_increaseTime", params: [259205] });
    await fixture.publicClient.request({ method: "evm_mine", params: [] });

    const finalized = parseOutput(await getTool(workerTools, "sic_finalize").invoke({ taskId }));
    assert.equal(finalized.status, "Accepted");

    const endBal = await fixture.readBalances();
    assert.equal(startBal.poster - endBal.poster, 2_000_000n);
    assert.equal(endBal.worker - startBal.worker, 1_990_000n);
    assert.equal(endBal.treasury - startBal.treasury, 10_000n);
    assert.equal(endBal.escrow, 0n);
  });
});
