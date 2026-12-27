/**
 * Gas budget for one renounced browser deploy, used to quote how much to send to the throwaway key.
 * `test/V1BrowserDeploy.test.ts` (hardhat) fails if a real run uses more than this, so raise it
 * only with that test's measured figure in the commit message.
 */
// Measured 42,710,329 gas on Hardhat (2026-12-21): own EAS + registry, 19 creations, wiring,
// 10 schemas, bootstrap, transports, both seals, 11 renounces.
export const V1_DEPLOY_GAS_BUDGET = 48_000_000n;

/** Includes both folders, the inline poem, the logo chunk and manager, and all file attestations. */
export const V1_DEMO_CONTENT_GAS_BUDGET = 26_000_000n;

/** The largest single transaction (SystemAccount.bootstrap); a chain's block gas limit must fit it. */
export const V1_DEPLOY_MAX_TX_GAS = 11_000_000n;

/**
 * The EFSRouter creation, estimated on Hardhat. A chain that prices new code and storage higher
 * (EIP-8037 state gas) estimates the same creation higher; every figure above is scaled by that
 * ratio (`scaledBudgets`). `test/V1BrowserDeploy.test.ts` (hardhat) pins this to the Hardhat
 * estimate. Measured 4,329,400 on Hardhat (2026-12-27); live Sepolia estimated 31,326,734 the same
 * day, so a Sepolia deploy is quoted about 7.2 times these budgets.
 */
export const V1_ROUTER_CREATION_GAS = 4_329_400n;

export interface DeployBudgets {
  deploy: bigint;
  demo: bigint;
  /** The largest single transaction; the chain's block gas limit must hold it. */
  maxTx: bigint;
}

/**
 * The budgets scaled by liveRouterGas / V1_ROUTER_CREATION_GAS, rounded up. A ratio below 1
 * counts as 1. Without a live estimate (a session saved before this check) they stay as measured.
 */
export function scaledBudgets(liveRouterGas?: bigint): DeployBudgets {
  const scale = (gas: bigint) =>
    liveRouterGas === undefined || liveRouterGas <= V1_ROUTER_CREATION_GAS
      ? gas
      : (gas * liveRouterGas + V1_ROUTER_CREATION_GAS - 1n) / V1_ROUTER_CREATION_GAS;
  return {
    deploy: scale(V1_DEPLOY_GAS_BUDGET),
    demo: scale(V1_DEMO_CONTENT_GAS_BUDGET),
    maxTx: scale(V1_DEPLOY_MAX_TX_GAS),
  };
}

function budgetGas(budgets: DeployBudgets, withDemo: boolean): bigint {
  return budgets.deploy + (withDemo ? budgets.demo : 0n);
}

/**
 * Funding to ask for: budget × current gas price × 1.5 for fee swings. Whatever is left is refunded.
 */
export function fundingQuote(gasPrice: bigint, withDemo: boolean, budgets = scaledBudgets()): bigint {
  return (budgetGas(budgets, withDemo) * gasPrice * 3n) / 2n;
}

/** The least balance a fresh deploy starts with: budget × current gas price × 1.1. */
export function fundingMinimum(gasPrice: bigint, withDemo: boolean, budgets = scaledBudgets()): bigint {
  return (budgetGas(budgets, withDemo) * gasPrice * 11n) / 10n;
}
