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
import {
  type Account,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
  encodeFunctionData,
  getAddress,
  getContractAddress,
} from "viem";
import {
  easAbi,
  indexerAbi,
  mirrorResolverAbi,
  ownableAbi,
  schemaRegistryAbi,
  systemAccountAbi,
} from "./abis";
import { type V1DeployBundle, codeMatches } from "./bundle";
import { type Address, type DeployPlan, type Hex, ZERO_ADDRESS, ZERO_HASH } from "./plan";
import { BOOTSTRAP_SCAFFOLDING, PROXIED, type ProxiedName, SCHEMAS } from "./schemas";

/** ERC-1967 slots. */
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
export const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as const;

export type Ownership = "keep" | "renounce";

export interface EngineContext {
  plan: DeployPlan;
  bundle: V1DeployBundle;
  publicClient: PublicClient;
  walletClient: WalletClient<Transport, Chain, Account>;
  log: (msg: string) => void;
  isCancelled?: () => boolean;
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

/** OZ v5 TransparentUpgradeableProxy creates its ProxyAdmin with `new` as its first creation (nonce 1). */
export function proxyAdminOf(proxy: Address): Address {
  return getContractAddress({ from: proxy, nonce: 1n });
}

function slotAddress(word: Hex | undefined): Address {
  if (!word || word === "0x") return ZERO_ADDRESS;
  return getAddress(`0x${word.slice(-40)}`);
}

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

async function read<T>(ctx: EngineContext, address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []): Promise<T> {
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
          args: [p.EdgeResolver, u.PIN, u.TAG, ZERO_ADDRESS, ZERO_HASH, p.MirrorResolver, u.MIRROR, plan.schemaRegistry],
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

async function systemTag(ctx: EngineContext, indexer: Address): Promise<Hex> {
  const root = await read<Hex>(ctx, indexer, indexerAbi, "rootAnchorUID");
  if (root === ZERO_HASH) return ZERO_HASH;
  const tags = await read<Hex>(ctx, indexer, indexerAbi, "resolvePath", [root, "tags"]);
  if (tags === ZERO_HASH) return ZERO_HASH;
  return read<Hex>(ctx, indexer, indexerAbi, "resolvePath", [tags, "system"]);
}

function bootstrapSteps(plan: DeployPlan): Step[] {
  const { proxies: p, schemaUIDs: u } = plan;
  return [
    {
      id: "bootstrap",
      label: "Create the root, /tags and /transports folders as the system account",
      async done(ctx) {
        return (await systemTag(ctx, p.EFSIndexer)) !== ZERO_HASH;
      },
      async run(ctx) {
        await send(ctx, "bootstrap", {
          to: p.SystemAccount,
          data: encodeFunctionData({
            abi: systemAccountAbi,
            functionName: "bootstrap",
            args: [
              p.EFSIndexer,
              u.ANCHOR,
              BOOTSTRAP_SCAFFOLDING.map(a => ({ name: a.name, parentIndex: BigInt(a.parentIndex), anchorSchemaToRegister: ZERO_HASH })),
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
        const root = await read<Hex>(ctx, p.EFSIndexer, indexerAbi, "rootAnchorUID");
        const transports = await read<Hex>(ctx, p.EFSIndexer, indexerAbi, "resolvePath", [root, "transports"]);
        if (transports === ZERO_HASH) throw new DeployStopped("transports", "/transports is missing after bootstrap.");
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
  return (["seal", "sealModules"] as const).map(fn => ({
    id: fn,
    label: fn === "seal" ? "Seal the system account's bootstrap" : "Seal the system account's module list",
    async done(ctx) {
      return read<boolean>(ctx, sa, systemAccountAbi, fn === "seal" ? "bootstrapSealed" : "modulesSealed");
    },
    async run(ctx) {
      await send(ctx, fn, { to: sa, data: encodeFunctionData({ abi: systemAccountAbi, functionName: fn }) });
    },
  }));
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
          throw new DeployStopped("check-admins", `The ${n} proxy points at ${slotAddress(impl)}, not its planned implementation.`, true);
        }
        if (slotAddress(admin) !== proxyAdminOf(proxy)) {
          throw new DeployStopped("check-admins", `The ${n} proxy's admin is ${slotAddress(admin)}, not the ProxyAdmin it created.`, true);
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
      if (!code || code === "0x") throw new DeployStopped("check-eas", `There is no contract at the EAS address ${plan.eas}.`);
      const registry = await read<Address>(ctx, plan.eas, easAbi, "getSchemaRegistry");
      if (getAddress(registry) !== getAddress(plan.schemaRegistry)) {
        throw new DeployStopped("check-eas", `EAS ${plan.eas} uses registry ${registry}, not ${plan.schemaRegistry}.`);
      }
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
export async function runSteps(ctx: EngineContext, steps: Step[], onProgress?: (p: RunProgress) => void): Promise<void> {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (ctx.isCancelled?.()) throw new Error(CANCELLED);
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

/**
 * Send everything the key holds, minus the transfer's own fee, to `to`. Pins maxFee = priority fee,
 * so the fee is exactly gas × price and nothing is left. Chains that add a separate data fee (some
 * L2s) refuse that exact amount; the second try keeps back a 2% margin.
 */
export async function refundAll(ctx: EngineContext, to: Address): Promise<{ sent: bigint; hash?: Hex }> {
  const account = ctx.walletClient.account;
  await waitForIdleNonce(ctx, "refund");
  const balance = await ctx.publicClient.getBalance({ address: account.address });
  if (balance === 0n) return { sent: 0n };
  // A plain transfer to an address with no code costs exactly 21000, and an exact limit leaves no
  // unused-gas dust (some nodes estimate 21001). A contract recipient gets its estimate.
  const targetCode = await ctx.publicClient.getCode({ address: to });
  const gas =
    !targetCode || targetCode === "0x" ? 21_000n : await ctx.publicClient.estimateGas({ account, to, value: 1n });
  const gasPrice = await ctx.publicClient.getGasPrice();
  const price = gasPrice * 2n;
  for (const keepBack of [0n, balance / 50n]) {
    const value = balance - gas * price - keepBack;
    if (value <= 0n) return { sent: 0n };
    try {
      const hash = await ctx.walletClient.sendTransaction({
        account,
        chain: ctx.walletClient.chain,
        to,
        value,
        gas,
        ...(await supports1559(ctx) ? { maxFeePerGas: price, maxPriorityFeePerGas: price } : { gasPrice: price }),
      });
      const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: 300_000 });
      if (receipt.status !== "success") throw new Error(`refund ${hash} reverted`);
      return { sent: value, hash };
    } catch (e) {
      if (keepBack !== 0n) throw e;
    }
  }
  return { sent: 0n };
}

async function supports1559(ctx: EngineContext): Promise<boolean> {
  const block = await ctx.publicClient.getBlock();
  return block.baseFeePerGas !== null && block.baseFeePerGas !== undefined;
}

export type { ProxiedName };
