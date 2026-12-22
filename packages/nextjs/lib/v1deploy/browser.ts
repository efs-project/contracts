/**
 * Run a {@link DeploySession} in the browser: clients over the session's RPC URL, the plan, the
 * steps, and the record (ADR-0072).
 */
import type { V1DeployBundle } from "./bundle";
import { demoContentSteps } from "./demo";
import { type EngineContext, type RunProgress, type Step, buildSteps, refundAll, runSteps } from "./engine";
import { type DeployPlan, buildDeployPlan } from "./plan";
import { type V1DeploymentRecord, recordFromPlan } from "./record";
import { type DeploySession, saveSession } from "./session";
import { type Chain, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export function sessionChain(s: DeploySession): Chain {
  return {
    id: s.chainId,
    name: s.name,
    nativeCurrency: { name: s.currencySymbol, symbol: s.currencySymbol, decimals: 18 },
    rpcUrls: { default: { http: [s.rpcUrl] } },
  };
}

export function sessionContext(
  s: DeploySession,
  bundle: V1DeployBundle,
  hooks: Pick<EngineContext, "log" | "isCancelled" | "onReceipt">,
): { ctx: EngineContext; plan: DeployPlan; steps: Step[] } {
  // Record each hash the moment it is sent, so a crash right after can't lose it from the proof.
  const onSent = (hash: `0x${string}`) => {
    if (!s.txs.includes(hash)) s.txs.push(hash);
    saveSession(s);
  };
  const chain = sessionChain(s);
  const transport = http(s.rpcUrl, { timeout: 60_000, retryCount: 3 });
  const account = privateKeyToAccount(s.privateKey);
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 2_000 });
  const walletClient = createWalletClient({ chain, transport, account, pollingInterval: 2_000 });
  // A fresh key starts at nonce 0, so the plan is the same on every resume.
  const plan = buildDeployPlan({
    bundle,
    chainId: s.chainId,
    deployer: account.address,
    startNonce: 0,
    existingEas: s.existingEas,
  });
  const ctx: EngineContext = {
    plan,
    bundle,
    publicClient: publicClient as any,
    walletClient: walletClient as any,
    ...hooks,
    onSent,
  };
  const steps = buildSteps(plan, { ownership: "renounce", contentSteps: s.demoContent ? demoContentSteps(plan) : [] });
  return { ctx, plan, steps };
}

export async function runSession(
  s: DeploySession,
  bundle: V1DeployBundle,
  hooks: Pick<EngineContext, "log" | "isCancelled" | "onReceipt"> & { onProgress?: (p: RunProgress) => void },
): Promise<V1DeploymentRecord> {
  const { ctx, plan, steps } = sessionContext(s, bundle, hooks);
  await runSteps(ctx, steps, hooks.onProgress);
  s.deployed = true;
  saveSession(s);
  return recordFromPlan(plan, { ownership: "renounce", demoContent: s.demoContent, txs: s.txs });
}

export async function refundSession(s: DeploySession, bundle: V1DeployBundle, to: `0x${string}`) {
  const { ctx } = sessionContext(s, bundle, { log: () => {} });
  return refundAll(ctx, to);
}

export function sessionRecord(s: DeploySession, bundle: V1DeployBundle): V1DeploymentRecord {
  const plan = buildDeployPlan({
    bundle,
    chainId: s.chainId,
    deployer: s.address,
    startNonce: 0,
    existingEas: s.existingEas,
  });
  return recordFromPlan(plan, { ownership: "renounce", demoContent: s.demoContent, txs: s.txs });
}
