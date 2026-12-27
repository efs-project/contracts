/**
 * The browser deploy engine for EFS v1 (ADR-0072).
 *
 * Runs a {@link DeployPlan} from a throwaway key, one transaction at a time, in a fixed order of
 * steps. Every step has a `done` check that reads the chain, so a resumed run skips finished
 * steps by what the chain says, never by what local storage remembers.
 *
 * Rules every send follows:
 *  - wait until the key has nothing pending, so nonces never race;
 *  - a contract creation goes out only at its planned nonce, otherwise the run stops: a used nonce
 *    means its planned address can never be filled and every schema UID that hashes it is lost;
 *  - estimate gas first and stop if the estimate fails (the call would revert);
 *  - stop on any mined revert, and check the effect the step promised.
 *
 * With `ownership: "renounce"` the run ends with every owner set to the zero address: the
 * SystemAccount sealed, then ownership renounced on the indexer, MirrorResolver, SystemAccount and
 * all eight ProxyAdmins. After that nobody can upgrade or reconfigure anything.
 */
import { easAbi, indexerAbi, mirrorResolverAbi, ownableAbi, schemaRegistryAbi, systemAccountAbi } from "./abis";
import { type V1DeployBundle, codeMatches } from "./bundle";
import { ADMIN_SLOT, IMPLEMENTATION_SLOT, checkScaffolding, proxyAdminOf, slotAddress } from "./onchain";
import { type Address, type DeployPlan, type Hex, ZERO_ADDRESS, ZERO_HASH } from "./plan";
import { BOOTSTRAP_SCAFFOLDING, PROXIED, type ProxiedName, SCHEMAS } from "./schemas";
import {
  type Account,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
  encodeFunctionData,
  getAddress,
} from "viem";
import { estimateL1Fee } from "viem/op-stack";

export { ADMIN_SLOT, IMPLEMENTATION_SLOT, proxyAdminOf };

export type Ownership = "keep" | "renounce";

export interface EngineContext {
  plan: DeployPlan;
  bundle: V1DeployBundle;
  publicClient: PublicClient;
  walletClient: WalletClient<Transport, Chain, Account>;
  log: (msg: string) => void;
  isCancelled?: () => boolean;
  /** Called with every transaction hash as soon as it is sent, before it mines (the provenance list). */
  onSent?: (hash: Hex) => void;
  /** Called with every mined receipt, for spend tracking. */
  onReceipt?: (r: { hash: Hex; gasUsed: bigint; effectiveGasPrice: bigint }) => void;
}

export interface Step {
  id: string;
  label: string;
  done: (ctx: EngineContext) => Promise<boolean>;
  run: (ctx: EngineContext) => Promise<void>;
}

export class DeployStopped extends Error {
  constructor(
    readonly stepId: string,
    message: string,
    readonly unrecoverable = false,
  ) {
    super(message);
    this.name = "DeployStopped";
  }
}

export const CANCELLED = "__V1_DEPLOY_CANCELLED__";

async function waitForIdleNonce(ctx: EngineContext, stepId: string): Promise<number> {
  const address = ctx.walletClient.account.address;
  for (let i = 0; i < 120; i++) {
    const [latest, pending] = await Promise.all([
      ctx.publicClient.getTransactionCount({ address, blockTag: "latest" }),
      ctx.publicClient.getTransactionCount({ address, blockTag: "pending" }),
    ]);
    if (latest === pending) return latest;
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new DeployStopped(stepId, "An earlier transaction from the deploy key is still pending after four minutes.");
}

/** Send one transaction from the deploy key. `nonce` pins a contract creation to its planned nonce. */
export async function send(
  ctx: EngineContext,
  stepId: string,
  tx: { to?: Address; data: Hex; value?: bigint; nonce?: number },
): Promise<void> {
  if (ctx.isCancelled?.()) throw new Error(CANCELLED);
  const account = ctx.walletClient.account;
  const nonce = await waitForIdleNonce(ctx, stepId);
  if (tx.nonce !== undefined && nonce !== tx.nonce) {
    throw new DeployStopped(
      stepId,
      `The deploy key is at nonce ${nonce}, but this contract must be created at nonce ${tx.nonce}. ` +
        "Something else used the key, so the planned addresses can't all be filled. Refund and start a new deploy.",
      true,
    );
  }
  let gas: bigint;
  try {
    gas = await ctx.publicClient.estimateGas({ account, to: tx.to, data: tx.data, value: tx.value });
  } catch (e) {
    throw new DeployStopped(stepId, `The chain says this step would fail: ${short(e)}`);
  }
  const block = await ctx.publicClient.getBlock();
  let limit = (gas * 13n) / 10n;
  if (limit > block.gasLimit) limit = block.gasLimit;
  const hash = await ctx.walletClient.sendTransaction({
    account,
    chain: ctx.walletClient.chain,
    to: tx.to,
    data: tx.data,
    value: tx.value,
    gas: limit,
    nonce,
  });
  ctx.onSent?.(hash);
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (receipt.status !== "success") {
    throw new DeployStopped(stepId, `Transaction ${hash} reverted on chain.`);
  }
  ctx.onReceipt?.({ hash, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice });
}

function short(e: unknown): string {
  const m = e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e);
  return m.split("\n")[0].slice(0, 300);
}

async function read<T>(
  ctx: EngineContext,
  address: Address,
  abi: readonly unknown[],
  functionName: string,
  args: unknown[] = [],
): Promise<T> {
  return (await ctx.publicClient.readContract({ address, abi: abi as any, functionName, args } as any)) as T;
}

// ── Steps ─────────────────────────────────────────────────────────────────────

function creationSteps(plan: DeployPlan): Step[] {
  return plan.creations.map(c => ({
    id: c.id,
    label: c.label,
    async done(ctx) {
      const code = await ctx.publicClient.getCode({ address: c.address });
      if (!code || code === "0x") return false;
      if (!codeMatches(ctx.bundle, c.contract, code)) {
        throw new DeployStopped(c.id, `${c.address} already holds code that isn't the bundled ${c.contract}.`, true);
      }
      return true;
    },
    async run(ctx) {
      await send(ctx, c.id, { data: c.data, nonce: c.nonce });
      const code = await ctx.publicClient.getCode({ address: c.address });
      if (!codeMatches(ctx.bundle, c.contract, code)) {
        throw new DeployStopped(c.id, `${c.label} mined, but ${c.address} doesn't hold the bundled code.`, true);
      }
    },
  }));
}

function wireStep(plan: DeployPlan): Step {
  const { proxies: p, schemaUIDs: u } = plan;
  return {
    id: "wire",
    label: "Wire the indexer to its resolvers",
    async done(ctx) {
      return (await read<Address>(ctx, p.EFSIndexer, indexerAbi, "edgeResolver")) !== ZERO_ADDRESS;
    },
    async run(ctx) {
      await send(ctx, "wire", {
        to: p.EFSIndexer,
        data: encodeFunctionData({
          abi: indexerAbi,
          functionName: "wireContracts",
          args: [
            p.EdgeResolver,
            u.PIN,
            u.TAG,
            ZERO_ADDRESS,
            ZERO_HASH,
            p.MirrorResolver,
            u.MIRROR,
            plan.schemaRegistry,
          ],
        }),
      });
    },
  };
}

/** Register ANCHOR last, right before bootstrap, to keep the window for a foreign root anchor to one block. */
function registerSteps(plan: DeployPlan): Step[] {
  const ordered = [...SCHEMAS.filter(s => s.name !== "ANCHOR"), ...SCHEMAS.filter(s => s.name === "ANCHOR")];
  return ordered.map(s => {
    const uid = plan.schemaUIDs[s.name];
    return {
      id: `register:${s.name}`,
      label: `Register the ${s.name} schema`,
      async done(ctx) {
        const rec = await read<{ uid: Hex }>(ctx, plan.schemaRegistry, schemaRegistryAbi, "getSchema", [uid]);
        return rec.uid === uid;
      },
      async run(ctx) {
        await send(ctx, `register:${s.name}`, {
          to: plan.schemaRegistry,
          data: encodeFunctionData({
            abi: schemaRegistryAbi,
            functionName: "register",
            args: [s.fieldString, plan.proxies[s.resolver], s.revocable],
          }),
        });
      },
    };
  });
}

function bootstrapSteps(plan: DeployPlan): Step[] {
  const { proxies: p, schemaUIDs: u } = plan;
  return [
    {
      id: "bootstrap",
      label: "Create the root, /tags and /transports folders as the system account",
      // Not "do the folders exist": a foreign root could exist. bootstrap is idempotent over its own
      // anchors and reverts PollutedAnchor on anyone else's, so it runs until the seal.
      async done(ctx) {
        return read<boolean>(ctx, p.SystemAccount, systemAccountAbi, "bootstrapSealed");
      },
      async run(ctx) {
        const root = await read<Hex>(ctx, p.EFSIndexer, indexerAbi, "rootAnchorUID");
        if (root !== ZERO_HASH) {
          const { problems } = await checkScaffolding(ctx.publicClient, {
            indexer: p.EFSIndexer,
            eas: plan.eas,
            systemAccount: p.SystemAccount,
            anchorSchemaUID: u.ANCHOR,
          });
          const foreign = problems.filter(m => m.includes("was not written by the system account"));
          if (foreign.length > 0) {
            throw new DeployStopped(
              "bootstrap",
              `Someone else wrote EFS folders on this deploy before its bootstrap: ${foreign.join(" ")} ` +
                "These addresses can't become a clean EFS. Refund and start a new deploy.",
              true,
            );
          }
        }
        await send(ctx, "bootstrap", {
          to: p.SystemAccount,
          data: encodeFunctionData({
            abi: systemAccountAbi,
            functionName: "bootstrap",
            args: [
              p.EFSIndexer,
              u.ANCHOR,
              BOOTSTRAP_SCAFFOLDING.map(a => ({
                name: a.name,
                parentIndex: BigInt(a.parentIndex),
                anchorSchemaToRegister: ZERO_HASH,
              })),
            ],
          }),
        });
      },
    },
    {
      id: "transports",
      label: "Point the mirror resolver at /transports",
      async done(ctx) {
        return (await read<Hex>(ctx, p.MirrorResolver, mirrorResolverAbi, "transportsAnchorUID")) !== ZERO_HASH;
      },
      async run(ctx) {
        const { problems, transportsUID: transports } = await checkScaffolding(ctx.publicClient, {
          indexer: p.EFSIndexer,
          eas: plan.eas,
          systemAccount: p.SystemAccount,
          anchorSchemaUID: u.ANCHOR,
        });
        if (problems.length > 0) throw new DeployStopped("transports", problems.join(" "), true);
        await send(ctx, "transports", {
          to: p.MirrorResolver,
          data: encodeFunctionData({ abi: mirrorResolverAbi, functionName: "setTransportsAnchor", args: [transports] }),
        });
      },
    },
  ];
}

function sealSteps(plan: DeployPlan): Step[] {
  const sa = plan.proxies.SystemAccount;
  const check: Step = {
    id: "check-scaffolding",
    label: "Check the system account wrote every bootstrap folder and holds no modules",
    async done() {
      return false;
    },
    async run(ctx) {
      const { problems } = await checkScaffolding(ctx.publicClient, {
        indexer: plan.proxies.EFSIndexer,
        eas: plan.eas,
        systemAccount: sa,
        anchorSchemaUID: plan.schemaUIDs.ANCHOR,
      });
      const modules = await read<Address[]>(ctx, sa, systemAccountAbi, "getAuthorizedModules");
      if (modules.length > 0) problems.push(`The system account authorizes modules ${modules.join(", ")}.`);
      if (problems.length > 0) throw new DeployStopped("check-scaffolding", problems.join(" "), true);
    },
  };
  const seals: Step[] = (["seal", "sealModules"] as const).map(fn => ({
    id: fn,
    label: fn === "seal" ? "Seal the system account's bootstrap" : "Seal the system account's module list",
    async done(ctx) {
      return read<boolean>(ctx, sa, systemAccountAbi, fn === "seal" ? "bootstrapSealed" : "modulesSealed");
    },
    async run(ctx) {
      await send(ctx, fn, { to: sa, data: encodeFunctionData({ abi: systemAccountAbi, functionName: fn }) });
    },
  }));
  return [check, ...seals];
}

/** Every owner role in a v1 deploy: 3 Ownable contracts + one ProxyAdmin per proxy (8). */
export function ownerRoles(plan: DeployPlan): { id: string; label: string; address: Address }[] {
  const roles = (["EFSIndexer", "MirrorResolver", "SystemAccount"] as const).map(n => ({
    id: `owner:${n}`,
    label: `${n} owner`,
    address: plan.proxies[n],
  }));
  for (const n of PROXIED) {
    roles.push({ id: `admin:${n}`, label: `${n} ProxyAdmin owner`, address: proxyAdminOf(plan.proxies[n]) });
  }
  return roles;
}

function renounceSteps(plan: DeployPlan): Step[] {
  const adminCheck: Step = {
    id: "check-admins",
    label: "Check each proxy's admin is the ProxyAdmin it created",
    async done() {
      return false;
    },
    async run(ctx) {
      for (const n of PROXIED) {
        const proxy = plan.proxies[n];
        const [impl, admin] = await Promise.all([
          ctx.publicClient.getStorageAt({ address: proxy, slot: IMPLEMENTATION_SLOT }),
          ctx.publicClient.getStorageAt({ address: proxy, slot: ADMIN_SLOT }),
        ]);
        if (slotAddress(impl) !== getAddress(plan.impls[n])) {
          throw new DeployStopped(
            "check-admins",
            `The ${n} proxy points at ${slotAddress(impl)}, not its planned implementation.`,
            true,
          );
        }
        if (slotAddress(admin) !== proxyAdminOf(proxy)) {
          throw new DeployStopped(
            "check-admins",
            `The ${n} proxy's admin is ${slotAddress(admin)}, not the ProxyAdmin it created.`,
            true,
          );
        }
      }
    },
  };
  const renounces: Step[] = ownerRoles(plan).map(r => ({
    id: `renounce:${r.id}`,
    label: `Renounce the ${r.label}`,
    async done(ctx) {
      return (await read<Address>(ctx, r.address, ownableAbi, "owner")) === ZERO_ADDRESS;
    },
    async run(ctx) {
      const owner = await read<Address>(ctx, r.address, ownableAbi, "owner");
      if (getAddress(owner) !== getAddress(plan.deployer)) {
        throw new DeployStopped(`renounce:${r.id}`, `The ${r.label} is ${owner}, not the deploy key.`, true);
      }
      await send(ctx, `renounce:${r.id}`, {
        to: r.address,
        data: encodeFunctionData({ abi: ownableAbi, functionName: "renounceOwnership" }),
      });
    },
  }));
  return [adminCheck, ...renounces];
}

/** EAS check for a reused EAS: it must be bound to the registry the plan registers in. */
function easCheckStep(plan: DeployPlan): Step {
  return {
    id: "check-eas",
    label: "Check the chain's EAS",
    async done() {
      return plan.deploysEas;
    },
    async run(ctx) {
      const code = await ctx.publicClient.getCode({ address: plan.eas });
      if (!code || code === "0x")
        throw new DeployStopped("check-eas", `There is no contract at the EAS address ${plan.eas}.`);
      const registry = await read<Address>(ctx, plan.eas, easAbi, "getSchemaRegistry");
      if (getAddress(registry) !== getAddress(plan.schemaRegistry)) {
        throw new DeployStopped("check-eas", `EAS ${plan.eas} uses registry ${registry}, not ${plan.schemaRegistry}.`);
      }
      const regCode = await ctx.publicClient.getCode({ address: plan.schemaRegistry });
      if (!regCode || regCode === "0x") {
        throw new DeployStopped("check-eas", `There is no contract at the schema registry ${plan.schemaRegistry}.`);
      }
      // An EAS this bundle didn't build can't be proven from its code. The page asks the visitor to
      // confirm it, and the verifier never gives such a deployment the immutable badge.
    },
  };
}

export interface StepOptions {
  ownership: Ownership;
  /** Steps that write demo content, run after the scaffolding and before the seals. */
  contentSteps?: Step[];
}

export function buildSteps(plan: DeployPlan, opts: StepOptions): Step[] {
  return [
    easCheckStep(plan),
    ...creationSteps(plan),
    wireStep(plan),
    ...registerSteps(plan),
    ...bootstrapSteps(plan),
    ...(opts.contentSteps ?? []),
    ...sealSteps(plan),
    ...(opts.ownership === "renounce" ? renounceSteps(plan) : []),
  ];
}

export interface RunProgress {
  stepId: string;
  index: number;
  total: number;
  state: "skipped" | "running" | "done";
}

/** Run every step in order. Throws {@link DeployStopped} (or the cancel sentinel) on the first problem. */
export async function runSteps(
  ctx: EngineContext,
  steps: Step[],
  onProgress?: (p: RunProgress) => void,
): Promise<void> {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (ctx.isCancelled?.()) throw new Error(CANCELLED);
    // A transaction still pending from before a reload must land first, or done() would read its
    // contract as missing and the send would find the nonce already used.
    await waitForIdleNonce(ctx, step.id);
    if (await step.done(ctx)) {
      onProgress?.({ stepId: step.id, index: i, total: steps.length, state: "skipped" });
      continue;
    }
    onProgress?.({ stepId: step.id, index: i, total: steps.length, state: "running" });
    ctx.log(step.label);
    await step.run(ctx);
    onProgress?.({ stepId: step.id, index: i, total: steps.length, state: "done" });
  }
}

/** The OP Stack's GasPriceOracle predeploy, present on Optimism, Base and the other OP chains. */
export const OP_GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F" as const;

/** Whether the chain adds an OP-Stack data fee on top of gas × gas price. */
export async function hasOpDataFee(client: PublicClient): Promise<boolean> {
  const code = await client.getCode({ address: OP_GAS_PRICE_ORACLE }).catch(() => undefined);
  return !!code && code !== "0x";
}

/**
 * Send the key's whole balance, less the fee, to `to`. Pins maxFee = priority fee, so the fee is
 * exactly gas × price. `left` is the balance read back afterwards.
 *
 * On a chain with an OP-Stack data fee the transfer also pays that fee, which can't be priced
 * exactly in advance, so the refund keeps back twice the oracle's estimate (a second try, four
 * times). What the data fee doesn't use stays on the key; `allowedLeft` is that reserve. Elsewhere
 * a node that refuses the exact amount gets a second try keeping back 2%, which adds nothing to
 * `allowedLeft`: what that try leaves is real money, so the key is kept. `allowedLeft` also covers
 * the refund's own unused gas when its limit is above 21000 (see below).
 */
export async function refundAll(
  ctx: EngineContext,
  to: Address,
): Promise<{ sent: bigint; hash?: Hex; block?: bigint; left: bigint; allowedLeft: bigint }> {
  const account = ctx.walletClient.account;
  const nonce = await waitForIdleNonce(ctx, "refund");
  const balance = await ctx.publicClient.getBalance({ address: account.address });
  const left = () => ctx.publicClient.getBalance({ address: account.address });
  if (balance === 0n) return { sent: 0n, left: 0n, allowedLeft: 0n };
  const gasPrice = await ctx.publicClient.getGasPrice();
  const price = gasPrice * 2n;
  // Less than a transfer's fee at this moment's price: nothing to send now. The key is kept (the
  // price may fall); only the person can choose to forget it. Answered before any estimate, which
  // some nodes refuse outright for a sender this poor.
  const nothingToSend = { sent: 0n, left: balance, allowedLeft: 0n };
  if (balance <= 21_000n * price) return nothingToSend;
  // A plain transfer to an address with no code costs exactly 21000 on most chains, and an exact
  // limit leaves no unused-gas dust (some nodes estimate 21001). Where the node asks for more
  // (Arbitrum adds its L1 cost as gas; a contract recipient runs code), the estimate is used, and
  // the gas it doesn't burn comes back to the key: up to (limit − 21000) × price may stay there.
  const targetCode = await ctx.publicClient.getCode({ address: to });
  const estimate = await ctx.publicClient.estimateGas({ account, to, value: 1n });
  const codeless = !targetCode || targetCode === "0x";
  const gas = (codeless && estimate <= 21_100n) || estimate < 21_000n ? 21_000n : estimate;
  if (balance <= gas * price) return nothingToSend;
  const fees = (await supports1559(ctx)) ? { maxFeePerGas: price, maxPriorityFeePerGas: price } : { gasPrice: price };
  let keepBacks = [0n, balance / 50n];
  let reserves = [0n, 0n];
  if (await hasOpDataFee(ctx.publicClient)) {
    // The chain object here names no oracle, so pass the predeploy's address explicitly.
    const dataFee = await estimateL1Fee(
      ctx.walletClient as any,
      {
        account,
        chain: ctx.walletClient.chain,
        gasPriceOracleAddress: OP_GAS_PRICE_ORACLE,
        to,
        value: balance - gas * price,
        gas,
        ...fees,
      } as any,
    );
    keepBacks = [dataFee * 2n, dataFee * 4n];
    reserves = keepBacks;
  }
  for (const [i, keepBack] of keepBacks.entries()) {
    const value = balance - gas * price - keepBack;
    if (value <= 0n) return { sent: 0n, left: await left(), allowedLeft: 0n };
    let hash: Hex;
    try {
      hash = await ctx.walletClient.sendTransaction({
        account,
        chain: ctx.walletClient.chain,
        to,
        value,
        gas,
        ...fees,
      });
    } catch (e) {
      // Retry only a send the node refused. If the nonce moved, the first one went out after all,
      // and a second would sit behind it unpayable.
      const pending = await ctx.publicClient.getTransactionCount({ address: account.address, blockTag: "pending" });
      if (i === keepBacks.length - 1 || pending !== nonce) throw e;
      continue;
    }
    ctx.onSent?.(hash);
    const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (receipt.status !== "success") throw new Error(`refund ${hash} reverted`);
    // Read the balance at the refund's own block, so a node that lags behind it can't report the
    // refunded money as still there.
    const after = await ctx.publicClient.getBalance({ address: account.address, blockNumber: receipt.blockNumber });
    return {
      sent: value,
      hash,
      block: receipt.blockNumber,
      left: after,
      allowedLeft: reserves[i] + (gas - 21_000n) * price,
    };
  }
  return { sent: 0n, left: await left(), allowedLeft: 0n };
}

async function supports1559(ctx: EngineContext): Promise<boolean> {
  const block = await ctx.publicClient.getBlock();
  return block.baseFeePerGas !== null && block.baseFeePerGas !== undefined;
}

export type { ProxiedName };
