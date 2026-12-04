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

const { DEFAULT_GAS_POLICY, gasPolicyFor, maxOnchainBytes } = await import("../../lib/efs/gasPolicy.ts");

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
