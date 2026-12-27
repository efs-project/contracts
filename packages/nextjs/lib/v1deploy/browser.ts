/**
 * Run a {@link DeploySession} in the browser: clients over the session's RPC URL, the plan, the
 * steps, and the record (ADR-0072).
 */
import { fundingMinimum } from "./budget";
import type { V1DeployBundle } from "./bundle";
import { demoContentSteps } from "./demo";
import {
  DeployStopped,
  type EngineContext,
  type RunProgress,
  type Step,
  buildSteps,
  refundAll,
  runSteps,
} from "./engine";
import { type DeployPlan, buildDeployPlan } from "./plan";
import { checkDeployPrice } from "./priceCheck";
import { type V1DeploymentRecord, recordFromPlan } from "./record";
import {
  type DeploySession,
  REFUND_KEEP_SECONDS,
  REFUND_SETTLE_BLOCKS,
  destroySession,
  isCurrentSession,
  saveSession,
} from "./session";
import {
  type Chain,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatUnits,
  http,
  keccak256,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { networkCurrency } from "~~/utils/efs/customNetworks";

export function sessionChain(s: DeploySession): Chain {
  return {
    id: s.chainId,
    name: s.name,
    nativeCurrency: networkCurrency(s.chainId, s.currencySymbol),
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
export async function withKeyLock<T>(s: DeploySession, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const run = () => {
    if (!isCurrentSession(s)) throw new Error("This deploy changed in another tab. Reload before continuing.");
    return fn();
  };
  if (!locks) return run();
  return locks.request(`efs.v1.deployKey.${s.address.toLowerCase()}`, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error("This deploy key is busy in another tab or action. Wait for it to finish.");
    return run();
  });
}

export function sessionContext(
  s: DeploySession,
  bundle: V1DeployBundle,
  hooks: Pick<EngineContext, "log" | "isCancelled" | "onReceipt">,
  refund = false,
): { ctx: EngineContext; plan: DeployPlan; steps: Step[] } {
  // Record each hash the moment it is sent, so a crash right after can't lose it from the proof.
  const onSent = (hash: `0x${string}`) => {
    // Mark the key before a refund is broadcast so a crash cannot offer Resume.
    if (refund && !s.deployed) s.retired = true;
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
  if (s.retired || s.refundedAt || s.deployed) throw new Error("This key can only refund.");
  const { ctx, plan, steps } = sessionContext(s, bundle, hooks);
  await pruneTxs(s, ctx.publicClient as PublicClient);
  await runSteps(ctx, steps, hooks.onProgress);
  s.deployed = true;
  saveSession(s);
  return recordFromPlan(plan, { ownership: "renounce", demoContent: s.demoContent, txs: s.txs });
}

/** What {@link deploySession} reads from the chain before it starts. */
export interface PricingClient {
  getBlock(): Promise<{ gasLimit: bigint }>;
  estimateGas(args: { account: `0x${string}`; data: `0x${string}` }): Promise<bigint>;
  getBalance(args: { address: `0x${string}` }): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
}

/**
 * Deploy or resume: price the deploy on the chain again, then run it, all under the key lock.
 *
 * The person may come back to a funded key after the chain's prices moved. The check saves the
 * new estimate into the session, so it runs inside the lock, after the lock has checked that this
 * tab's copy is still the stored one: a stale tab then stops having written nothing.
 */
export async function deploySession(
  s: DeploySession,
  bundle: V1DeployBundle,
  client: PricingClient,
  currency: { decimals: number; symbol: string },
  hooks: Pick<EngineContext, "log" | "isCancelled" | "onReceipt"> & { onProgress?: (p: RunProgress) => void },
): Promise<V1DeploymentRecord> {
  return withKeyLock(s, async () => {
    const block = await client.getBlock();
    const price = await checkDeployPrice(client, bundle, {
      chainId: s.chainId,
      existingEas: s.existingEas,
      blockGasLimit: block.gasLimit,
    });
    if (!price.ok) throw new DeployStopped("price", price.message);
    if (s.routerGas !== price.routerGas.toString()) {
      s.routerGas = price.routerGas.toString();
      saveSession(s);
    }
    if (s.txs.length === 0) {
      const [held, nowPrice] = await Promise.all([client.getBalance({ address: s.address }), client.getGasPrice()]);
      const need = fundingMinimum(nowPrice, s.demoContent, price.budgets);
      if (held < need) {
        const amount = (v: bigint) => `${formatUnits(v, currency.decimals)} ${currency.symbol}`;
        throw new DeployStopped(
          "price",
          `The deploy now needs at least ${amount(need)} on the key, which holds ${amount(held)}. Nothing was sent. Send the difference, then resume.`,
        );
      }
    }
    return runSession(s, bundle, hooks);
  });
}

/** Send the key's balance home, and mark the session refunded (the key itself is kept, see below). */
export async function refundSession(s: DeploySession, bundle: V1DeployBundle, to: `0x${string}`) {
  const { ctx } = sessionContext(s, bundle, { log: () => {} }, true);
  // A refund starts unmarked: a stale mark from an earlier refund must not let this one's leftover
  // be deleted with the key.
  s.refundedAt = undefined;
  s.allowedLeft = undefined;
  saveSession(s);
  const result = await refundAll(ctx, to);
  await pruneTxs(s, ctx.publicClient as PublicClient);
  // Nothing was on the key: count it refunded from now, so it settles.
  const block =
    result.block ?? (result.left <= result.allowedLeft ? await ctx.publicClient.getBlockNumber() : undefined);
  if (block !== undefined) markRefunded(s, block, result);
  return { ...result, refunded: s.refundedAt !== undefined };
}

export function markRefunded(s: DeploySession, block: bigint, result: { left: bigint; allowedLeft: bigint }) {
  if (result.left > result.allowedLeft) return;
  s.refundedAt = block.toString();
  // Any increase after this block is new money, even inside the fee reserve.
  s.allowedLeft = result.left.toString();
  saveSession(s);
}

/**
 * Delete a refunded key once its refund is REFUND_SETTLE_BLOCKS deep, a day of chain time has
 * passed since it, and the balance still reads no more than the refund's actual remainder.
 * Returns "deleted", "settling" (not deep enough yet), "kept" (deep enough, within the day), or
 * "funded" (money arrived since: the key is unmarked and offered for refund again).
 */
export async function settleSession(
  s: DeploySession,
  client: PublicClient = createPublicClient({ chain: sessionChain(s), transport: http(s.rpcUrl, { timeout: 20_000 }) }),
): Promise<"deleted" | "settling" | "kept" | "funded"> {
  if (s.refundedAt === undefined) return "funded";
  // A later poll in this same tab can unmark the live session while this one awaits RPC.
  // The lock must compare the copy we started with, including its original refund block.
  const snapshot = { ...s, txs: [...s.txs] };
  const refundBlockNumber = BigInt(s.refundedAt);
  // A restarted dev chain or a changed URL answers for another chain; never delete on its word.
  if ((await client.getChainId()) !== s.chainId) return "settling";
  const head = await client.getBlockNumber();
  if (head < refundBlockNumber) return "settling";
  const balance = await client.getBalance({ address: s.address, blockNumber: head });
  if (balance > BigInt(snapshot.allowedLeft ?? "0")) {
    return withKeyLock(snapshot, async () => {
      s.refundedAt = undefined;
      saveSession(s);
      return "funded" as const;
    });
  }
  if (head < refundBlockNumber + REFUND_SETTLE_BLOCKS) return "settling";
  // ...and a day of chain time since the refund, for money still on its way. Chain time, so a
  // wrong clock on this computer can't shorten it.
  const [refundBlock, headBlock] = await Promise.all([
    client.getBlock({ blockNumber: refundBlockNumber }),
    client.getBlock({ blockNumber: head }),
  ]);
  // Deep enough, but within the day: nothing can change soon, so a caller may look less often.
  if (headBlock.timestamp < refundBlock.timestamp + REFUND_KEEP_SECONDS) return "kept";
  // Another tab may have reopened the key since this read began; delete only the copy we checked.
  return withKeyLock(snapshot, async () => {
    destroySession(s.address);
    return "deleted" as const;
  });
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
