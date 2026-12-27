/**
 * Run a {@link DeploySession} in the browser: clients over the session's RPC URL, the plan, the
 * steps, and the record (ADR-0072).
 */
import type { V1DeployBundle } from "./bundle";
import { demoContentSteps } from "./demo";
import { type EngineContext, type RunProgress, type Step, buildSteps, refundAll, runSteps } from "./engine";
import { type DeployPlan, buildDeployPlan } from "./plan";
import { type V1DeploymentRecord, recordFromPlan } from "./record";
import {
  type DeploySession,
  REFUND_KEEP_SECONDS,
  REFUND_SETTLE_BLOCKS,
  destroySession,
  listSessions,
  saveSession,
} from "./session";
import {
  type Chain,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export function sessionChain(s: DeploySession): Chain {
  return {
    id: s.chainId,
    name: s.name,
    nativeCurrency: { name: s.currencySymbol, symbol: s.currencySymbol, decimals: 18 },
    rpcUrls: { default: { http: [s.rpcUrl] } },
  };
}

/**
 * The wallet client, signing locally and recording each hash BEFORE it is broadcast, so a send that
 * times out after reaching the node is still in the provenance list. A hash that never lands is
 * pruned later ({@link pruneTxs}).
 */
function recordingWallet(wc: WalletClient, onSent: (hash: `0x${string}`) => void): WalletClient {
  const sendTransaction = async (args: any) => {
    const request = await wc.prepareTransactionRequest(args);
    const serializedTransaction = await wc.signTransaction(request as any);
    onSent(keccak256(serializedTransaction));
    return wc.sendRawTransaction({ serializedTransaction });
  };
  const writeContract = async ({ abi, functionName, args, address, ...rest }: any) =>
    sendTransaction({ ...rest, to: address, data: encodeFunctionData({ abi, functionName, args }) });
  return { ...wc, sendTransaction, writeContract } as WalletClient;
}

/**
 * Drop recorded hashes the chain doesn't have (signed but refused, or replaced), once nothing from
 * the key is pending. A hash is kept unless the node positively says it doesn't know it.
 */
export async function pruneTxs(s: DeploySession, client: PublicClient): Promise<void> {
  const [latest, pending] = await Promise.all([
    client.getTransactionCount({ address: s.address, blockTag: "latest" }),
    client.getTransactionCount({ address: s.address, blockTag: "pending" }),
  ]);
  if (latest !== pending || s.txs.length <= latest) return;
  const known: `0x${string}`[] = [];
  for (const hash of s.txs) {
    const tx = await client
      .getTransaction({ hash })
      .catch((e: Error) => (e.name === "TransactionNotFoundError" ? null : "keep"));
    if (tx !== null) known.push(hash);
  }
  s.txs = known;
  saveSession(s);
}

/**
 * Run `fn` holding this key's lock, so two tabs (or a double click) can't deploy or refund the same
 * key at once. Throws if another holder has it.
 */
export async function withKeyLock<T>(address: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return fn();
  return locks.request(`efs.v1.deployKey.${address.toLowerCase()}`, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error("This deploy key is busy in another tab or action. Wait for it to finish.");
    return fn();
  });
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
  const walletClient = recordingWallet(
    createWalletClient({ chain, transport, account, pollingInterval: 2_000 }),
    onSent,
  );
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
  await pruneTxs(s, ctx.publicClient as PublicClient);
  await runSteps(ctx, steps, hooks.onProgress);
  s.deployed = true;
  saveSession(s);
  return recordFromPlan(plan, { ownership: "renounce", demoContent: s.demoContent, txs: s.txs });
}

/** Send the key's balance home, and mark the session refunded (the key itself is kept, see below). */
export async function refundSession(s: DeploySession, bundle: V1DeployBundle, to: `0x${string}`) {
  const { ctx } = sessionContext(s, bundle, { log: () => {} });
  // A refund starts unmarked: a stale mark from an earlier refund must not let this one's leftover
  // be deleted with the key.
  s.refundedAt = undefined;
  s.allowedLeft = undefined;
  saveSession(s);
  const result = await refundAll(ctx, to);
  if (result.hash && !s.deployed) s.retired = true;
  await pruneTxs(s, ctx.publicClient as PublicClient);
  // Nothing was on the key: count it refunded from now, so it settles.
  const block =
    result.block ?? (result.left <= result.allowedLeft ? await ctx.publicClient.getBlockNumber() : undefined);
  if (block !== undefined && result.left <= result.allowedLeft) {
    s.refundedAt = block.toString();
    s.allowedLeft = result.allowedLeft.toString();
    saveSession(s);
  }
  return { ...result, refunded: s.refundedAt !== undefined && result.left <= result.allowedLeft };
}

/**
 * Delete a refunded key once its refund is REFUND_SETTLE_BLOCKS deep and the balance still reads 0
 * (or no more than the data-fee remainder the refund was allowed to leave).
 * Returns "deleted", "settling" (not deep enough yet), or "funded" (money arrived since: the key
 * is unmarked and offered for refund again).
 */
export async function settleSession(
  s: DeploySession,
  client: PublicClient = createPublicClient({ chain: sessionChain(s), transport: http(s.rpcUrl, { timeout: 20_000 }) }),
): Promise<"deleted" | "settling" | "funded"> {
  if (s.refundedAt === undefined) return "funded";
  // A restarted dev chain or a changed URL answers for another chain; never delete on its word.
  if ((await client.getChainId()) !== s.chainId) return "settling";
  const head = await client.getBlockNumber();
  const balance = await client.getBalance({ address: s.address, blockNumber: head });
  if (balance > BigInt(s.allowedLeft ?? "0")) {
    s.refundedAt = undefined;
    saveSession(s);
    return "funded";
  }
  if (head < BigInt(s.refundedAt) + REFUND_SETTLE_BLOCKS) return "settling";
  // ...and a day of chain time since the refund, for money still on its way. Chain time, so a
  // wrong clock on this computer can't shorten it.
  const [refundBlock, headBlock] = await Promise.all([
    client.getBlock({ blockNumber: BigInt(s.refundedAt) }),
    client.getBlock({ blockNumber: head }),
  ]);
  if (headBlock.timestamp < refundBlock.timestamp + REFUND_KEEP_SECONDS) return "settling";
  // Another tab may have reopened the key since this read began; delete only the copy we checked.
  const stored = listSessions().find(x => x.address === s.address);
  if (!stored || stored.refundedAt !== s.refundedAt || stored.txs.length !== s.txs.length) return "settling";
  destroySession(s.address);
  return "deleted";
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
