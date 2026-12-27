/**
 * Price the deploy on the chain itself, before a key exists and again before a run starts.
 *
 * The funding budgets in budget.ts were measured on Hardhat. A chain that prices new code and
 * storage higher (EIP-8037 state gas) needs several times that gas for the same deploy. The page
 * asks the chain's RPC to estimate one creation, EFSRouter, the largest contract, from a
 * placeholder deployer, and scales every budget by the ratio to its Hardhat figure.
 */
import { type DeployBudgets, scaledBudgets } from "./budget";
import type { V1DeployBundle } from "./bundle";
import { buildDeployPlan } from "./plan";

/** The estimate's sender and the plan's deployer. It needs no balance: the estimate names no fee. */
export const PRICE_CHECK_DEPLOYER = "0x0000000000000000000000000000000000000000" as const;

export type PriceCheck = { ok: true; routerGas: bigint; budgets: DeployBudgets } | { ok: false; message: string };

interface EstimatingClient {
  estimateGas(args: { account: `0x${string}`; data: `0x${string}` }): Promise<bigint>;
}

export async function checkDeployPrice(
  client: EstimatingClient,
  bundle: V1DeployBundle,
  args: {
    chainId: number;
    existingEas?: { eas: `0x${string}`; schemaRegistry: `0x${string}` };
    blockGasLimit: bigint;
  },
): Promise<PriceCheck> {
  const plan = buildDeployPlan({
    bundle,
    chainId: args.chainId,
    deployer: PRICE_CHECK_DEPLOYER,
    startNonce: 0,
    existingEas: args.existingEas,
  });
  const router = plan.creations.find(c => c.id === "create:EFSRouter");
  if (!router) throw new Error("The deploy plan has no EFSRouter creation.");
  let routerGas: bigint;
  try {
    routerGas = await client.estimateGas({ account: PRICE_CHECK_DEPLOYER, data: router.data });
  } catch (e) {
    return { ok: false, message: noEstimate(short(e)) };
  }
  if (routerGas <= 0n) return { ok: false, message: noEstimate(`it answered ${routerGas}`) };
  const budgets = scaledBudgets(routerGas);
  const largest = budgets.maxTx > routerGas ? budgets.maxTx : routerGas;
  if (largest > args.blockGasLimit) {
    return {
      ok: false,
      message: `This chain's blocks hold ${args.blockGasLimit.toLocaleString()} gas; the largest deploy step needs about ${largest.toLocaleString()} here.`,
    };
  }
  return { ok: true, routerGas, budgets };
}

function noEstimate(why: string): string {
  return `This chain's RPC couldn't estimate the deploy's gas (${why}), so the page can't work out how much to ask for. Nothing was sent. Try another RPC for this chain.`;
}

/** The node's own words where viem kept them (`details`), else viem's summary. */
function short(e: unknown): string {
  const err = e as { details?: string; shortMessage?: string };
  const m = e instanceof Error ? err.details || err.shortMessage || e.message : String(e);
  return m.split("\n")[0].slice(0, 300);
}
