import assert from "node:assert/strict";
import { test } from "node:test";

// gasPolicy.ts imports its sibling without a file extension (as the app does), which
// node's own resolver does not accept; resolve those the way uploadOnchainFile.test.ts does.
type ResolveHookContext = { parentURL?: string };
type ResolveHookResult = { url: string; shortCircuit?: boolean };
type NextResolve = (specifier: string, context: ResolveHookContext) => ResolveHookResult;
type ModuleWithRegisterHooks = {
  registerHooks(hooks: {
    resolve: (specifier: string, context: ResolveHookContext, nextResolve: NextResolve) => ResolveHookResult;
  }): void;
};
const { registerHooks } = (await import("node:module")) as unknown as ModuleWithRegisterHooks;
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
      }
      throw e;
    }
  },
});

const {
  DEFAULT_GAS_POLICY,
  MAX_POLICY_ESTIMATE,
  MAX_TX_GAS_LIMIT,
  classifyEstimateError,
  describeEstimateFailure,
  estimateWithRetry,
  fitsOneTransaction,
  gasPolicyFor,
  maxOnchainBytes,
  mirrorUriGasProblem,
  onchainSizeProblem,
  policyGasFor,
  policyGasLimit,
} = await import("../../lib/efs/gasPolicy.ts");
const { allViemEstimateErrors, viemEstimateError, RPC_REPLIES } = await import("./viemErrorFixtures.ts");
// Real viem errors, built by viem's http transport from raw JSON-RPC replies.
const viemErrors = await allViemEstimateErrors();

const TX_GAS_CAP = 2n ** 24n; // EIP-7825

test("a chain without an entry keeps the long-standing limits and no gas ceiling", () => {
  for (const chainId of [31337, 26001993, 1, undefined]) {
    const policy = gasPolicyFor(chainId);
    assert.equal(policy, DEFAULT_GAS_POLICY);
    assert.equal(policy.maxTxGas, undefined);
    assert.equal(policy.chunkSize, 24000);
    assert.equal(policy.maxChunks, 1000);
    assert.equal(policy.inlineMaxBytes, 4096);
    assert.equal(maxOnchainBytes(policy), 24_000_000);
  }
});

test("Sepolia keeps every upload transaction under the 2^24 cap, with room to spare", () => {
  const policy = gasPolicyFor(11155111);
  assert.ok(policy.maxTxGas !== undefined && policy.maxTxGas < TX_GAS_CAP);
  // Measured on live Sepolia, 2026-12-04 (see gasPolicy.ts): a chunk deploy is about
  // 1,559 gas per byte + 0.21M, a manager deploy about 112k per chunk address + 0.71M.
  const chunkDeployGas = 210_000n + 1_559n * BigInt(policy.chunkSize);
  const managerDeployGas = 710_000n + 112_000n * BigInt(policy.maxChunks);
  assert.ok(chunkDeployGas <= policy.maxTxGas, `chunk deploy ${chunkDeployGas}`);
  assert.ok(managerDeployGas <= policy.maxTxGas, `manager deploy ${managerDeployGas}`);
  assert.equal(maxOnchainBytes(policy), policy.chunkSize * policy.maxChunks);
  assert.ok(policy.inlineMaxBytes < DEFAULT_GAS_POLICY.inlineMaxBytes);
});

test("Sepolia caps a mirror URI at 3,000 UTF-8 bytes; other chains only at MirrorResolver's 8,192", () => {
  const sepolia = gasPolicyFor(11155111);
  assert.equal(mirrorUriGasProblem("x".repeat(3_000), sepolia), null);
  assert.match(
    mirrorUriGasProblem("x".repeat(3_001), sepolia) ?? "",
    /^This link is 3,001 bytes; on this network a mirror link can be at most 3,000 bytes.*Nothing was sent/,
  );
  // Bytes, not characters: 1,500 two-byte characters fit, 1,501 do not.
  assert.equal(mirrorUriGasProblem("\u00e9".repeat(1_500), sepolia), null);
  assert.match(mirrorUriGasProblem("\u00e9".repeat(1_501), sepolia) ?? "", /3,002 bytes/);
  assert.equal(mirrorUriGasProblem("x".repeat(8_000), DEFAULT_GAS_POLICY), null);
});

test("the on-chain size refusal gives both sizes in bytes", () => {
  const sepolia = gasPolicyFor(11155111);
  assert.equal(onchainSizeProblem(1_175_000, sepolia), null);
  assert.equal(
    onchainSizeProblem(1_200_000, sepolia),
    "File too large for on-chain upload: it is 1,200,000 bytes, and this network takes at most 1,175,000 bytes " +
      "(125 chunks of 9,400 bytes). Use IPFS or Arweave for large files.",
  );
  assert.equal(onchainSizeProblem(24_000_000, DEFAULT_GAS_POLICY), null);
  assert.match(onchainSizeProblem(24_000_001, DEFAULT_GAS_POLICY) ?? "", /at most 24,000,000 bytes \(1000 chunks/);
});

test("policyGasLimit is the estimate + 20%, never above 2^24", () => {
  assert.equal(MAX_TX_GAS_LIMIT, TX_GAS_CAP);
  assert.equal(policyGasLimit(10_000_000n), 12_000_000n);
  assert.equal(policyGasLimit(13_981_013n), 16_777_215n); // just under
  assert.equal(policyGasLimit(15_000_000n), TX_GAS_CAP); // a part at the split ceiling gets exactly 2^24
  assert.equal(policyGasLimit(16_000_000n), TX_GAS_CAP);
});

test("a single transaction keeps 5% headroom under 2^24: estimates up to 15,978,300 (the v1 SDK's vectors)", () => {
  assert.equal(MAX_POLICY_ESTIMATE, 15_978_300n);
  assert.ok(MAX_POLICY_ESTIMATE * 21n <= TX_GAS_CAP * 20n);
  assert.ok((MAX_POLICY_ESTIMATE + 1n) * 21n > TX_GAS_CAP * 20n);
  assert.equal(fitsOneTransaction(15_978_300n), true);
  assert.equal(fitsOneTransaction(15_978_301n), false);
  assert.equal(policyGasLimit(15_978_300n), TX_GAS_CAP); // sent with gas 16,777,216
  // Every Sepolia split target and fixed-size deploy is inside it.
  assert.ok(fitsOneTransaction(gasPolicyFor(11155111).maxTxGas!));
  assert.ok(fitsOneTransaction(14_864_195n)); // a 9,400-byte chunk with nonzero bytes
});

// Every reply on both estimate paths: the class and the one-line message a person sees.
// A custom error on the deploy path is a bare revert to viem (it does not decode it
// there); deploys stop on any failure, so only the message matters for it.
const EXPECTED: Record<string, [ReturnType<typeof classifyEstimateError>, string]> = {
  "namedRevert/contract": ["reverted-with-reason", "the node says it would revert: Indexer: bad parent"],
  "namedRevert/deploy": ["reverted-with-reason", "the node says it would revert: Indexer: bad parent"],
  "customError/contract": ["reverted-with-reason", "the node says it would revert: custom error 0xdeadbeef"],
  "customError/deploy": ["reverted", "the node says it would revert: custom error 0xdeadbeef"],
  "bareRevert/contract": ["reverted", "the node says it would revert and gives no reason"],
  "bareRevert/deploy": ["reverted", "the node says it would revert and gives no reason"],
  "gasCap/contract": [
    "unavailable",
    "gas estimate failed: Missing or invalid parameters: gas required exceeds allowance (16777216)",
  ],
  "gasCap/deploy": [
    "unavailable",
    "gas estimate failed: Missing or invalid parameters: gas required exceeds allowance (16777216)",
  ],
  "unfunded/contract": [
    "unfunded",
    "the account cannot pay for it: insufficient funds for gas * price + value: balance 0, tx cost 1, overshot 1",
  ],
  "unfunded/deploy": [
    "unfunded",
    "the account cannot pay for it: insufficient funds for gas * price + value: balance 0, tx cost 1, overshot 1",
  ],
  // viem turns a -32603 on the contract path into a "revert" with no data; it is not one.
  "internal/contract": ["unavailable", "gas estimate failed: Internal error"],
  "internal/deploy": ["unavailable", "gas estimate failed: An internal error was received: Internal error"],
  "rateLimited/contract": ["unavailable", "gas estimate failed: HTTP request failed (HTTP 429): rate limited"],
  "rateLimited/deploy": ["unavailable", "gas estimate failed: HTTP request failed (HTTP 429): rate limited"],
  // On viem 2.21.54 any non-2xx is an HttpRequestError, JSON-RPC body or not; later viem
  // versions turn this one into an RPC error with code 429, which is still not a revert.
  "rateLimitedRpc/contract": [
    "unavailable",
    'gas estimate failed: HTTP request failed (HTTP 429): {"code":429,"message":"Your app has exceeded its compute units per second capacity."}',
  ],
  "rateLimitedRpc/deploy": [
    "unavailable",
    'gas estimate failed: HTTP request failed (HTTP 429): {"code":429,"message":"Your app has exceeded its compute units per second capacity."}',
  ],
  "limitExceeded/contract": [
    "unavailable",
    "gas estimate failed: Request exceeds defined limit: daily request count exceeded, request rate limited",
  ],
  "limitExceeded/deploy": [
    "unavailable",
    "gas estimate failed: Request exceeds defined limit: daily request count exceeded, request rate limited",
  ],
  "timeout/contract": [
    "unavailable",
    "gas estimate failed: The request took too long to respond: The request timed out.",
  ],
  "timeout/deploy": [
    "unavailable",
    "gas estimate failed: The request took too long to respond: The request timed out.",
  ],
};

test("an estimate failure is told apart, from the errors viem really throws (both estimate paths)", () => {
  assert.deepEqual(Object.keys(viemErrors).sort(), Object.keys(EXPECTED).sort());
  for (const [key, [kind, message]] of Object.entries(EXPECTED)) {
    const e = viemErrors[key as keyof typeof viemErrors];
    assert.equal(classifyEstimateError(e), kind, `${key}: class`);
    assert.equal(describeEstimateFailure(e), message, `${key}: message`);
  }
  // Not a viem error at all: asked again.
  assert.equal(classifyEstimateError("429"), "unavailable");
});

test("estimateWithRetry asks again only while the node is unavailable", async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw viemErrors["rateLimited/contract"];
    return 7n;
  };
  assert.equal(await estimateWithRetry(flaky, [0, 0]), 7n);
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(
    estimateWithRetry(async () => {
      calls += 1;
      throw viemErrors["timeout/deploy"];
    }, [0, 0]),
    (e: unknown) => e === viemErrors["timeout/deploy"],
  );
  assert.equal(calls, 3, "two retries, then the last failure");

  calls = 0;
  await assert.rejects(
    estimateWithRetry(async () => {
      calls += 1;
      throw viemErrors["customError/contract"];
    }, [0, 0]),
  );
  assert.equal(calls, 1, "a revert is not asked again");

  calls = 0;
  await assert.rejects(
    estimateWithRetry(async () => {
      calls += 1;
      throw viemErrors["internal/contract"];
    }, [0, 0]),
  );
  assert.equal(calls, 3, "a node's internal error is asked again, though viem calls it a revert");
});

test("policyGasFor: no estimate without a ceiling; under one, the padded limit or a refusal before sending", async () => {
  let estimated = 0;
  const estimate = (gas: bigint) => async () => {
    estimated += 1;
    return gas;
  };
  assert.equal(
    await policyGasFor({ policy: DEFAULT_GAS_POLICY, what: "Chunk 1 of 1", estimate: estimate(1n) }),
    undefined,
  );
  assert.equal(estimated, 0);

  const sepolia = gasPolicyFor(11155111);
  assert.equal(await policyGasFor({ policy: sepolia, what: "x", estimate: estimate(10_000_000n) }), 12_000_000n);
  // A 9,400-byte chunk with nonzero bytes (measured 14,864,195) goes out at exactly 2^24.
  assert.equal(await policyGasFor({ policy: sepolia, what: "x", estimate: estimate(14_864_195n) }), TX_GAS_CAP);
  // The headroom boundary: 15,978,300 is sent at 2^24, one more is refused.
  assert.equal(await policyGasFor({ policy: sepolia, what: "x", estimate: estimate(15_978_300n) }), TX_GAS_CAP);
  await assert.rejects(
    policyGasFor({ policy: sepolia, what: "The chunk manager", estimate: estimate(15_978_301n) }),
    /^GasRefusal: The chunk manager was not sent: it needs about 15978301 gas, more than can be sent safely in one transaction: at most 15,978,300 leaves 5% headroom under 2\^24\.$/,
  );
  await assert.rejects(
    policyGasFor({
      policy: sepolia,
      what: "Chunk 2 of 3",
      estimate: async () => {
        throw viemErrors["rateLimited/deploy"];
      },
      retryDelaysMs: [0],
    }),
    /^GasRefusal: Chunk 2 of 3 was not sent \(gas estimate failed: HTTP request failed \(HTTP 429\): rate limited\)\.$/,
  );
  await assert.rejects(
    policyGasFor({
      policy: sepolia,
      what: "The chunk manager",
      estimate: async () => {
        throw await viemEstimateError(RPC_REPLIES.namedRevert, "deploy");
      },
      retryDelaysMs: [0],
    }),
    /^GasRefusal: The chunk manager was not sent \(the node says it would revert: Indexer: bad parent\)\.$/,
  );
});
