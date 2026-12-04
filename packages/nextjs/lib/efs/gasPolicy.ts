/**
 * Per-chain write limits for the Explorer's upload path.
 *
 * Most chains need none: a layer of attestations goes out as one `multiAttest`
 * and on-chain bytes go out in 24,000-byte SSTORE2 chunks. A chain gets an entry
 * here when its gas schedule makes those transactions too big to send.
 *
 * Sepolia has one. Since the Glamsterdam fork (EIP-8037/8038) new storage and new
 * code cost about 5–7× what they did, so the 7-record content layer of an upload
 * is ~17.0M gas and a full 24,000-byte chunk is ~37.6M. The network takes both
 * (only the execution share of a transaction is capped at 2^24 = 16,777,216), but
 * a wallet that caps the whole gas limit at 2^24 cannot send them. With this entry
 * every transaction the upload path builds is kept at or under `maxTxGas`.
 *
 * The numbers are measured on live Sepolia (read-only, 2026-12-04):
 *   - 9,400-byte chunk deploy: 14.75M gas (about 1,559 gas per byte + 0.21M).
 *   - chunk-manager deploy holding 125 chunk addresses: 14.70M (about 112k per
 *     address + 0.71M).
 *   - a MIRROR holding a file inline: about 8.1M at 1,024 bytes and 13.0M at 2,048,
 *     so about 4,750 gas per file byte (base64 in storage) against about 1,560 in a
 *     chunk. At the default 4,096 bytes that one attestation would be about 22.7M,
 *     over the cap with nothing to split. Past roughly 1 KB an inline upload also
 *     takes as many transactions as an SSTORE2 one, so the cap is 1,024. (Sepolia
 *     has no `/transports/data` anchor today, so nothing is stored inline there; the
 *     cap matters once someone creates one.)
 * A chain whose prices change needs its entry re-measured: chunk size, chunk count
 * and the inline cap are fixed here, they are not re-estimated at upload time.
 */
import { CHUNK_SIZE, MAX_CHUNKS } from "./sstore2";

export interface ChainGasPolicy {
  /**
   * Highest gas estimate one `multiAttest` may have. A layer above it is sent in
   * parts (see `submitLayered`). Unset = one transaction per layer, no estimate.
   */
  readonly maxTxGas?: bigint;
  /** SSTORE2 chunk size in bytes. */
  readonly chunkSize: number;
  /** Most chunks one chunk-manager deploy may hold. */
  readonly maxChunks: number;
  /**
   * Largest file stored inline as a `data:` MIRROR. Inline bytes live in contract
   * storage (base64, one slot per 32 characters) and one attestation cannot be
   * split, so a chain with `maxTxGas` needs a size whose MIRROR fits under it.
   */
  readonly inlineMaxBytes: number;
}

/** The limits every chain without an entry uses (the long-standing behaviour). */
export const DEFAULT_GAS_POLICY: ChainGasPolicy = {
  chunkSize: CHUNK_SIZE,
  maxChunks: MAX_CHUNKS,
  inlineMaxBytes: 4096,
};

const SEPOLIA_CHAIN_ID = 11155111;

const POLICY_BY_CHAIN: Readonly<Record<number, ChainGasPolicy>> = {
  [SEPOLIA_CHAIN_ID]: {
    maxTxGas: 15_000_000n,
    chunkSize: 9_400,
    maxChunks: 125,
    inlineMaxBytes: 1024,
  },
};

export function gasPolicyFor(chainId: number | undefined): ChainGasPolicy {
  return (chainId !== undefined && POLICY_BY_CHAIN[chainId]) || DEFAULT_GAS_POLICY;
}

/** Largest file the on-chain (SSTORE2) path takes on this chain, in bytes. */
export function maxOnchainBytes(policy: ChainGasPolicy): number {
  return policy.chunkSize * policy.maxChunks;
}
