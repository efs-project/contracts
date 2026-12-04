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
 * every upload transaction is estimated first and sent with an explicit gas limit
 * of the estimate + 20%, never above 2^24 (`policyGasLimit`), so a wallet does not
 * pad the limit past what it will send. A `multiAttest` estimated above `maxTxGas`
 * is split; a contract deploy or a single attestation estimated above
 * `MAX_POLICY_ESTIMATE` (15,978,300, which keeps 5% headroom under 2^24) is refused
 * before it is sent.
 *
 * The numbers are measured on live Sepolia (read-only, 2026-12-04):
 *   - 9,400-byte chunk deploy: 14.86M gas with nonzero bytes (14.75M zero-filled;
 *     about 1,559 gas per byte + 0.21M).
 *   - chunk-manager deploy holding 125 chunk addresses: 14.70M (about 112k per
 *     address + 0.71M).
 *   - a MIRROR holding a file inline: about 8.1M at 1,024 bytes and 13.0M at 2,048,
 *     so about 4,750 gas per file byte (base64 in storage) against about 1,560 in a
 *     chunk. At the default 4,096 bytes that one attestation would be about 22.7M,
 *     over 2^24 with nothing to split. At 1,024 bytes an inline upload takes 7
 *     transactions against 8 for SSTORE2; from about 1.6 KB the two are equal, so
 *     the cap is 1,024. (Sepolia has no `/transports/data` anchor today, so nothing
 *     is stored inline there; the cap matters once someone creates one.)
 *   - a MIRROR's URI: 3,313 bytes measured 14.78M and 3,808 bytes 16.47M, so a URI
 *     is capped at 3,000 bytes, which also leaves room for an attester's first write.
 * A chain whose prices change needs its entry re-measured: chunk size, chunk count
 * and the two byte caps are fixed here, they are not re-estimated at upload time.
 */
import { CHUNK_SIZE, MAX_CHUNKS } from "./sstore2";
import { BaseError, ContractFunctionRevertedError, ExecutionRevertedError, InsufficientFundsError } from "viem";

export interface ChainGasPolicy {
  /**
   * Highest gas estimate one `multiAttest` may have. A layer above it is sent in
   * parts (see `submitLayered`). Set = every upload transaction is estimated and
   * sent with an explicit gas limit (`policyGasLimit`). Unset = one transaction per
   * layer, no estimate, and the wallet picks the gas limit.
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
  /**
   * Longest MIRROR URI, in UTF-8 bytes, the Explorer attests on this chain. One
   * MIRROR cannot be split, and each 32 bytes of URI is a new storage slot. Checked
   * before an upload or pasted link sends anything. Unset = only MirrorResolver's
   * 8,192-byte cap.
   */
  readonly maxMirrorUriBytes?: number;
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
    maxMirrorUriBytes: 3_000,
  },
};

export function gasPolicyFor(chainId: number | undefined): ChainGasPolicy {
  return (chainId !== undefined && POLICY_BY_CHAIN[chainId]) || DEFAULT_GAS_POLICY;
}

/** Largest file the on-chain (SSTORE2) path takes on this chain, in bytes. */
export function maxOnchainBytes(policy: ChainGasPolicy): number {
  return policy.chunkSize * policy.maxChunks;
}

const bytes = (n: number) => `${n.toLocaleString("en-US")} bytes`;

/** The refusal for a file over `maxOnchainBytes`, or null when it fits. */
export function onchainSizeProblem(size: number, policy: ChainGasPolicy): string | null {
  const max = maxOnchainBytes(policy);
  if (size <= max) return null;
  return (
    `File too large for on-chain upload: it is ${bytes(size)}, and this network takes at most ${bytes(max)} ` +
    `(${policy.maxChunks} chunks of ${bytes(policy.chunkSize)}). Use IPFS or Arweave for large files.`
  );
}

/** The refusal for a MIRROR URI over the chain's `maxMirrorUriBytes`, or null when it fits. */
export function mirrorUriGasProblem(uri: string, policy: ChainGasPolicy): string | null {
  const max = policy.maxMirrorUriBytes;
  if (max === undefined) return null;
  const size = new TextEncoder().encode(uri).length;
  if (size <= max) return null;
  return (
    `This link is ${bytes(size)}; on this network a mirror link can be at most ${bytes(max)}, because a longer one ` +
    `needs more gas than a wallet can send in one transaction. Nothing was sent. Use a shorter link, such as an ` +
    `ipfs:// or ar:// one.`
  );
}

/** EIP-7825's per-transaction gas cap, 2^24. Under a gas policy no transaction asks for more. */
export const MAX_TX_GAS_LIMIT = 16_777_216n;

/**
 * The largest estimate a single transaction may have under a gas policy: est × 21 ≤ 2^24 × 20,
 * so its limit keeps at least 5% headroom over the estimate. Above it, `policyGasLimit` would
 * leave so little room that drift between estimate and inclusion runs the transaction out of
 * gas, a revert that is mined and paid for. A batch of several over it is split; a single
 * attestation or a deploy over it is refused with nothing sent. The same rule and figure as
 * the v1 SDK's `MAX_POLICY_ESTIMATE`.
 */
export const MAX_POLICY_ESTIMATE = 15_978_300n;

/** Whether a transaction with this estimate may be sent at all under a gas policy. */
export function fitsOneTransaction(estimate: bigint): boolean {
  return estimate * 21n <= MAX_TX_GAS_LIMIT * 20n;
}

/** The shared wording for a refusal over `MAX_POLICY_ESTIMATE` (the v1 SDK uses the same). */
export const HEADROOM_REFUSAL =
  "more than can be sent safely in one transaction: at most 15,978,300 leaves 5% headroom under 2^24";

/**
 * The explicit gas limit sent with a transaction on a chain with a gas policy: the
 * estimate + 20% for drift between estimate and inclusion, never above 2^24. Sent
 * because a wallet left to estimate pads on its own terms, which can turn a 15M
 * batch into a limit over 2^24 the wallet may then refuse. Same formula as the v1
 * SDK's `policyGasLimit`.
 */
export function policyGasLimit(estimate: bigint): bigint {
  const padded = (estimate * 6n) / 5n;
  return padded < MAX_TX_GAS_LIMIT ? padded : MAX_TX_GAS_LIMIT;
}

/**
 * Why a gas estimate failed:
 * - `reverted-with-reason`: the node says the call reverts and names why (a custom
 *   error, a reason string, revert data). The call itself is wrong; nothing fixes it.
 * - `reverted`: the node says it reverts with no reason. That is also what a node's
 *   estimate cap looks like when it is hit inside a resolver call.
 * - `unfunded`: the account cannot pay for it.
 * - `unavailable`: anything else (a timeout, a rate limit, a node that will not
 *   estimate something this big). Worth asking again.
 */
export type EstimateFailure = "reverted-with-reason" | "reverted" | "unfunded" | "unavailable";

export function classifyEstimateError(cause: unknown): EstimateFailure {
  if (!(cause instanceof BaseError)) return "unavailable";
  if (cause.walk(e => e instanceof InsufficientFundsError)) return "unfunded";
  const decoded = cause.walk(e => e instanceof ContractFunctionRevertedError);
  if (decoded instanceof ContractFunctionRevertedError) {
    return decoded.data !== undefined || decoded.signature !== undefined ? "reverted-with-reason" : "reverted";
  }
  const node = cause.walk(e => e instanceof ExecutionRevertedError);
  if (node instanceof ExecutionRevertedError) {
    // viem words it "Execution reverted with reason: <the node's reason>." when the node
    // gave one, and "Execution reverted for an unknown reason." when it did not.
    return /^Execution reverted with reason: \S/.test(node.shortMessage) ? "reverted-with-reason" : "reverted";
  }
  return "unavailable";
}

/** One line describing an estimate failure, for an error message. */
export function describeEstimateFailure(cause: unknown): string {
  const text = cause instanceof BaseError ? cause.shortMessage : cause instanceof Error ? cause.message : String(cause);
  const line = text.split("\n")[0].slice(0, 300);
  switch (classifyEstimateError(cause)) {
    case "reverted-with-reason":
    case "reverted":
      return `the node says it would revert: ${line}`;
    case "unfunded":
      return `the account cannot pay for it: ${line}`;
    default:
      return `gas estimate failed: ${line}`;
  }
}

/** Waits between estimate attempts when the node was `unavailable` (two retries). */
export const ESTIMATE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000];

/**
 * Run `estimate`, asking again after each delay in `retryDelaysMs` while it fails
 * as `unavailable`. Any other failure, or the last one, is thrown as is.
 */
export async function estimateWithRetry(
  estimate: () => Promise<bigint>,
  retryDelaysMs: readonly number[] = ESTIMATE_RETRY_DELAYS_MS,
): Promise<bigint> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await estimate();
    } catch (cause) {
      if (attempt >= retryDelaysMs.length || classifyEstimateError(cause) !== "unavailable") throw cause;
      await new Promise(resolve => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
}

/** Thrown by `policyGasFor` when a transaction is not sent. Its message is written for
 * the person uploading and can be shown as is. */
export class GasRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GasRefusal";
  }
}

/**
 * The explicit gas limit for one transaction the upload path sends outside
 * `submitLayered` (a chunk or chunk-manager deploy, a single MIRROR `attest`).
 * Without `maxTxGas` on the chain: undefined, and no estimate is made (the wallet
 * picks the limit, as before). With it: the estimate's `policyGasLimit`. Throws a
 * `GasRefusal`, before anything is sent, if the estimate fails (never a blind 2^24
 * send) or is above `MAX_POLICY_ESTIMATE`. `what` names the transaction in that error, e.g. "Chunk 3 of 5".
 */
export async function policyGasFor(args: {
  policy: ChainGasPolicy;
  what: string;
  estimate: () => Promise<bigint>;
  retryDelaysMs?: readonly number[];
}): Promise<bigint | undefined> {
  const { policy, what, estimate, retryDelaysMs } = args;
  if (policy.maxTxGas === undefined) return undefined;
  let gas: bigint;
  try {
    gas = await estimateWithRetry(estimate, retryDelaysMs);
  } catch (cause) {
    throw new GasRefusal(`${what} was not sent (${describeEstimateFailure(cause)}).`);
  }
  if (!fitsOneTransaction(gas)) {
    throw new GasRefusal(`${what} was not sent: it needs about ${gas} gas, ${HEADROOM_REFUSAL}.`);
  }
  return policyGasLimit(gas);
}
