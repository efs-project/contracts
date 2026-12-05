/**
 * Whether EFS is deployed on a chain, as far as the app's contract list knows: the chain has an
 * Indexer entry in deployedContracts.ts. A network can be offered before EFS exists on it
 * (Humanode, behind NEXT_PUBLIC_ENABLE_HUMANODE); the Explorer then says so instead of waiting on
 * reads that can never answer.
 */
export function hasEfsDeployment(
  declarations: Readonly<Record<number, Readonly<Record<string, unknown>> | undefined>> | null | undefined,
  chainId: number,
): boolean {
  return !!declarations?.[chainId]?.Indexer;
}
