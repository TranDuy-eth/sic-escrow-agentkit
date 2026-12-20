import { BaseError, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { formatUnitsExact } from "sic-escrow-mcp";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

export const BASE_MAINNET_CHAIN_ID = 8453;
export const DEFAULT_MAX_TASK_USDC = "5";
export const HARD_PROTOCOL_MAX_TASK_USDC = "100";
export const USDC_DECIMALS = 6;

const HARD_PROTOCOL_CEILING_UNITS = parseUnits(HARD_PROTOCOL_MAX_TASK_USDC, USDC_DECIMALS);

export const READ_ACTIONS = Object.freeze([
  "sic_config",
  "sic_quote",
  "sic_list_tasks",
  "sic_read_task",
  "sic_preview_resolve",
]);

export const WRITE_ACTIONS = Object.freeze([
  "sic_post_task",
  "sic_assign_worker",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_cancel",
  "sic_refund",
  "sic_dispute",
  "sic_resolve",
  "sic_finalize",
]);

export const ALL_SIC_ACTIONS = Object.freeze([
  "sic_config",
  "sic_quote",
  "sic_list_tasks",
  "sic_read_task",
  "sic_post_task",
  "sic_assign_worker",
  "sic_claim",
  "sic_submit",
  "sic_accept",
  "sic_cancel",
  "sic_refund",
  "sic_dispute",
  "sic_preview_resolve",
  "sic_resolve",
  "sic_finalize",
]);

const WRITE_ACTION_SET = new Set(WRITE_ACTIONS);

/**
 * Module-private WeakMap holding signing secrets so no privateKey is ever
 * attached as an enumerable or non-enumerable property on any guard instance.
 */
const GUARD_VAULT = new WeakMap();

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectSecrets(secret) {
  const items = [];
  if (Array.isArray(secret)) {
    for (const entry of secret) {
      if (typeof entry === "string" && entry.trim().length >= 8) {
        items.push(entry.trim());
      }
    }
  } else if (typeof secret === "string" && secret.trim().length >= 8) {
    items.push(secret.trim());
  }
  for (const envName of ["SIC_PRIVATE_KEY", "PRIVATE_KEY"]) {
    const envVal = process.env[envName]?.trim();
    if (envVal && envVal.length >= 8) {
      items.push(envVal);
    }
  }
  return items;
}

/**
 * Redacts any configured or passed private key (with or without 0x prefix)
 * from strings, logs, serialized payloads, and stack traces.
 */
export function scrubSecrets(str, secret) {
  let out = typeof str === "string" ? str : String(str ?? "");
  if (!out) return out;

  for (const candidate of collectSecrets(secret)) {
    const bare = candidate.replace(/^0x/i, "");
    if (bare.length >= 8) {
      out = out.replace(new RegExp(`(?:0x)?${escapeRegExp(bare)}`, "gi"), "[REDACTED]");
    }
    out = out.replace(new RegExp(escapeRegExp(candidate), "gi"), "[REDACTED]");
  }

  // Catch labeled private-key assignments without touching public tx/spec hashes.
  out = out.replace(
    /((?:sic_)?private[_-]?key\s*[:=]\s*["']?)(?:0x)?[0-9a-fA-F]{64}(["']?)/gi,
    "$1[REDACTED]$2",
  );
  return out;
}

/**
 * Wraps an unknown error into a clean Error instance with both message and stack
 * scrubbed of any secret material and free of raw cause/argument references.
 */
export function scrubError(error, secret) {
  let rawMessage;
  if (error instanceof BaseError) {
    rawMessage = error.shortMessage || error.message;
  } else if (error instanceof Error) {
    rawMessage = error.message;
  } else {
    rawMessage = String(error ?? "Unknown error");
  }

  const cleanMessage = scrubSecrets(rawMessage, secret);
  const clean = new Error(cleanMessage);
  if (error instanceof Error && error.name && error.name !== "Error") {
    clean.name = error.name;
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    clean.code = error.code;
  }
  const rawStack = error instanceof Error && error.stack ? error.stack : clean.stack;
  if (rawStack) {
    clean.stack = scrubSecrets(rawStack, secret);
  }
  return clean;
}

/**
 * Parses a decimal USDC string/number into exact 6-decimal base units using viem parseUnits.
 */
export function parseUsdcExact(value, label = "amount") {
  if (value === undefined || value === null || value === "") {
    throw new Error(`${label} is required as a decimal USDC string (e.g. "5" or "2.5").`);
  }
  const text = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`${label} must be a positive decimal USDC amount (got "${text}").`);
  }
  const [, fraction = ""] = text.split(".");
  if (fraction.length > USDC_DECIMALS) {
    throw new Error(
      `${label} "${text}" has more than ${USDC_DECIMALS} decimal places (USDC uses 6 decimals).`,
    );
  }
  const units = parseUnits(text, USDC_DECIMALS);
  if (units <= 0n) {
    throw new Error(`${label} must be greater than 0 USDC.`);
  }
  return units;
}

function isLikelyBaseMainnetRpc(rpcUrl) {
  if (typeof rpcUrl !== "string" || !rpcUrl.trim()) return false;
  const lower = rpcUrl.trim().toLowerCase();
  if (
    lower.includes("sepolia") ||
    lower.includes("testnet") ||
    lower.includes("goerli") ||
    lower.includes("127.0.0.1") ||
    lower.includes("localhost") ||
    lower.includes("0.0.0.0")
  ) {
    return false;
  }
  return (
    /(?:^|\/\/|\.)mainnet\.base\.org(?:\/|:|$)/.test(lower) ||
    /base[-_.]mainnet/.test(lower) ||
    /(?:^|\/\/)base\.llamarpc\.com(?:\/|:|$)/.test(lower) ||
    /(?:^|\/\/)base-rpc\.publicnode\.com(?:\/|:|$)/.test(lower) ||
    /(?:^|\/\/)1rpc\.io\/base(?:\/|$)/.test(lower)
  );
}

function extractChainSignals(target) {
  if (target === undefined || target === null) {
    return { chainId: null, networkId: null, rpcUrl: null };
  }
  if (typeof target === "number" || typeof target === "bigint") {
    return { chainId: Number(target), networkId: null, rpcUrl: null };
  }
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (/^\d+$/.test(trimmed)) {
      return { chainId: Number(trimmed), networkId: null, rpcUrl: null };
    }
    if (/^https?:\/\//i.test(trimmed) || /^wss?:\/\//i.test(trimmed)) {
      return { chainId: null, networkId: null, rpcUrl: trimmed };
    }
    return { chainId: null, networkId: trimmed, rpcUrl: null };
  }
  if (typeof target === "object") {
    const rawChainId = target.chainId ?? target.chain?.id ?? target.network?.chainId ?? null;
    const parsedChainId =
      rawChainId !== null && rawChainId !== undefined && /^\d+$/.test(String(rawChainId).trim())
        ? Number(String(rawChainId).trim())
        : null;
    const networkId =
      target.networkId ??
      target.network?.networkId ??
      (typeof target.chain?.name === "string" ? target.chain.name : null);
    const rpcUrl = target.rpcUrl ?? null;
    return { chainId: parsedChainId, networkId, rpcUrl };
  }
  return { chainId: null, networkId: null, rpcUrl: null };
}

/**
 * Creates the default-safe SIC guard enforcing:
 * 1. Dry-run by default unless allowWrites=true or SIC_ALLOW_WRITES=true / SIC_MCP_ALLOW_WRITES=true.
 * 2. Base Mainnet (8453) refusal unless mainnet=true or SIC_MAINNET=true.
 * 3. Per-task USDC spend cap (default "5", hard protocol ceiling "100") via parseUnits(..., 6).
 * 4. WeakMap secret isolation + custom inspect/toJSON redaction + error scrubbing.
 */
export function createSicSafetyGuard(options = {}) {
  const explicitAllowWrites =
    typeof options.allowWrites === "boolean" ? options.allowWrites : undefined;
  const explicitMainnet =
    typeof options.mainnet === "boolean"
      ? options.mainnet
      : typeof options.allowMainnet === "boolean"
        ? options.allowMainnet
        : undefined;

  const isAllowWrites = () => {
    if (explicitAllowWrites === false) return false;
    return (
      explicitAllowWrites === true ||
      process.env.SIC_ALLOW_WRITES === "true" ||
      process.env.SIC_MCP_ALLOW_WRITES === "true"
    );
  };

  const isMainnetAllowed = () => {
    if (explicitMainnet === false) return false;
    return explicitMainnet === true || process.env.SIC_MAINNET === "true";
  };

  const rawMaxUsdc = String(
    options.maxTaskUsdc ??
      process.env.SIC_MAX_TASK_USDC ??
      process.env.SIC_MCP_MAX_TASK_USDC ??
      DEFAULT_MAX_TASK_USDC,
  ).trim();

  const configuredMaxUnits = parseUsdcExact(rawMaxUsdc, "maxTaskUsdc");
  const effectiveMaxUnits =
    configuredMaxUnits > HARD_PROTOCOL_CEILING_UNITS
      ? HARD_PROTOCOL_CEILING_UNITS
      : configuredMaxUnits;
  const effectiveMaxUsdc =
    configuredMaxUnits > HARD_PROTOCOL_CEILING_UNITS ? HARD_PROTOCOL_MAX_TASK_USDC : rawMaxUsdc;

  const rawPrivateKey =
    typeof options.privateKey === "string" && options.privateKey.trim().length > 0
      ? options.privateKey.trim()
      : typeof process.env.SIC_PRIVATE_KEY === "string" && process.env.SIC_PRIVATE_KEY.trim().length > 0
        ? process.env.SIC_PRIVATE_KEY.trim()
        : null;

  let derivedSignerAddress = null;
  if (rawPrivateKey && /^0x[0-9a-fA-F]{64}$/.test(rawPrivateKey)) {
    try {
      derivedSignerAddress = privateKeyToAccount(rawPrivateKey).address;
    } catch {
      derivedSignerAddress = null;
    }
  }

  const guard = {};
  GUARD_VAULT.set(guard, { privateKey: rawPrivateKey });

  function getVaultKey() {
    return GUARD_VAULT.get(guard)?.privateKey ?? null;
  }

  function scrub(text) {
    return scrubSecrets(text, getVaultKey());
  }

  function wrapError(err) {
    return scrubError(err, getVaultKey());
  }

  function assertChainAllowed(target) {
    const { chainId, networkId, rpcUrl } = extractChainSignals(target);
    const normNet = typeof networkId === "string" ? networkId.trim().toLowerCase() : "";
    const isBaseMainnet =
      chainId === BASE_MAINNET_CHAIN_ID ||
      normNet === "base-mainnet" ||
      normNet === "base" ||
      isLikelyBaseMainnetRpc(rpcUrl);

    if (isBaseMainnet && !isMainnetAllowed()) {
      throw new Error(
        "Refusing Base mainnet (chainId 8453): SIC is testnet/dry-run by default. Set options.mainnet=true or SIC_MAINNET=true to enable Base mainnet.",
      );
    }

    if (
      chainId !== null &&
      chainId !== 31337 &&
      chainId !== 1337 &&
      chainId !== 84532 &&
      chainId !== BASE_MAINNET_CHAIN_ID
    ) {
      throw new Error(
        `Unsupported chainId ${chainId}. SIC supports Anvil (31337, 1337), Base Sepolia (84532), and Base mainnet (8453 with SIC_MAINNET=true).`,
      );
    }
    return true;
  }

  function assertSpendCap(amountInput, opts = {}) {
    let amountBaseUnits;
    if (opts.isBaseUnits === true) {
      const text = String(amountInput ?? "").trim();
      if (!/^[1-9]\d*$/.test(text)) {
        throw new Error("amountBaseUnits must be a positive integer string.");
      }
      amountBaseUnits = BigInt(text);
    } else {
      amountBaseUnits = parseUsdcExact(amountInput, "amount");
    }

    const formatted = formatUnitsExact(amountBaseUnits, USDC_DECIMALS);

    if (amountBaseUnits > HARD_PROTOCOL_CEILING_UNITS) {
      throw new Error(
        `Refusing task amount ${formatted} USDC: exceeds SIC hard protocol ceiling of ${HARD_PROTOCOL_MAX_TASK_USDC} USDC.`,
      );
    }

    if (amountBaseUnits > effectiveMaxUnits) {
      throw new Error(
        `Refusing task amount ${formatted} USDC: exceeds configured maxTaskUsdc spend cap of ${effectiveMaxUsdc} USDC.`,
      );
    }

    return {
      amountBaseUnits,
      amountUsdc: formatted,
    };
  }

  function isWriteAction(actionName) {
    return WRITE_ACTION_SET.has(actionName);
  }

  async function guardWrite(action, preview, executeFn) {
    if (!WRITE_ACTION_SET.has(action)) {
      throw new Error(`Unknown SIC write action: ${action}`);
    }
    if (!isAllowWrites()) {
      return {
        dryRun: true,
        action,
        preview,
        note: "Dry-run mode: set allowWrites=true or SIC_ALLOW_WRITES=true to broadcast.",
      };
    }
    if (typeof executeFn !== "function") {
      throw new Error(`Write execution callback missing for ${action}.`);
    }
    try {
      return await executeFn({ privateKey: getVaultKey(), signerAddress: derivedSignerAddress });
    } catch (error) {
      throw wrapError(error);
    }
  }

  async function guardRead(executeFn) {
    try {
      return await executeFn();
    } catch (error) {
      throw wrapError(error);
    }
  }

  function redactedSnapshot() {
    const hasKey = Boolean(getVaultKey());
    return {
      allowWrites: isAllowWrites(),
      mainnet: isMainnetAllowed(),
      maxTaskUsdc: effectiveMaxUsdc,
      hardProtocolMaxTaskUsdc: HARD_PROTOCOL_MAX_TASK_USDC,
      signerAddress: derivedSignerAddress,
      hasPrivateKey: hasKey,
      privateKey: hasKey ? "[REDACTED]" : null,
    };
  }

  Object.defineProperties(guard, {
    allowWrites: { get: isAllowWrites, enumerable: true },
    mainnet: { get: isMainnetAllowed, enumerable: true },
    maxTaskUsdc: { value: effectiveMaxUsdc, enumerable: true },
    configuredMaxTaskUsdc: { value: rawMaxUsdc, enumerable: true },
    maxTaskBaseUnits: { value: effectiveMaxUnits, enumerable: true },
    hardCeilingUsdc: { value: HARD_PROTOCOL_MAX_TASK_USDC, enumerable: true },
    hardCeilingBaseUnits: { value: HARD_PROTOCOL_CEILING_UNITS, enumerable: true },
    signerAddress: { value: derivedSignerAddress, enumerable: true },
    hasPrivateKey: { get: () => Boolean(getVaultKey()), enumerable: true },
    isWriteAction: { value: isWriteAction, enumerable: true },
    assertChainAllowed: { value: assertChainAllowed, enumerable: true },
    assertChain: { value: assertChainAllowed, enumerable: false },
    checkChain: { value: assertChainAllowed, enumerable: false },
    assertSpendCap: { value: assertSpendCap, enumerable: true },
    checkSpendCap: { value: assertSpendCap, enumerable: false },
    enforceSpendCap: { value: assertSpendCap, enumerable: false },
    parseUsdcAmount: { value: (v) => parseUsdcExact(v, "amount"), enumerable: true },
    guardWrite: { value: guardWrite, enumerable: true },
    executeWrite: { value: guardWrite, enumerable: false },
    guardRead: { value: guardRead, enumerable: true },
    scrub: { value: scrub, enumerable: true },
    scrubSecrets: { value: scrub, enumerable: false },
    scrubError: { value: wrapError, enumerable: true },
    toJSON: { value: redactedSnapshot, enumerable: false },
    toString: {
      value: () => `SicSafetyGuard ${JSON.stringify(redactedSnapshot())}`,
      enumerable: false,
    },
    [INSPECT_CUSTOM]: {
      value: () => redactedSnapshot(),
      enumerable: false,
    },
  });

  // If chainId or rpcUrl was explicitly passed to createSicSafetyGuard, enforce Base Mainnet gate eagerly.
  if (options.chainId !== undefined || options.rpcUrl !== undefined || options.networkId !== undefined) {
    assertChainAllowed({
      chainId: options.chainId,
      rpcUrl: options.rpcUrl,
      networkId: options.networkId,
    });
  }

  return Object.freeze(guard);
}
