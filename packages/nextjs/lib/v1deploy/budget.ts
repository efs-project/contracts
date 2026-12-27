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
 * Funding to ask for: budget × current gas price × 1.5 for fee swings. Whatever is left is refunded.
 */
export function fundingQuote(gasPrice: bigint, withDemo: boolean): bigint {
  const gas = V1_DEPLOY_GAS_BUDGET + (withDemo ? V1_DEMO_CONTENT_GAS_BUDGET : 0n);
  return (gas * gasPrice * 3n) / 2n;
}
