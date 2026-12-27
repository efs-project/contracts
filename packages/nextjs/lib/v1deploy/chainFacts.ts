/**
 * What the deploy page tells someone about a chain before they fund a key on it (ADR-0072).
 */
import { hasOpDataFee } from "./engine";
import type { PublicClient } from "viem";
import * as chains from "viem/chains";

/** The chain's name when viem knows it as a mainnet (real money), else undefined. */
export function knownMainnet(chainId: number): string | undefined {
  const chain = Object.values(chains).find(
    c => typeof c === "object" && c !== null && "id" in c && c.id === chainId,
  ) as { name: string; testnet?: boolean } | undefined;
  return chain && !chain.testnet ? chain.name : undefined;
}

/**
 * Whether the chain charges a data fee on top of gas × gas price (the OP Stack: Optimism, Base and
 * the other OP chains). The quote leaves it out, and the refund keeps a little back for it.
 */
export const hasExtraDataFee = (client: PublicClient) => hasOpDataFee(client);
