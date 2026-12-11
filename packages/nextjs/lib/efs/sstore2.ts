/**
 * SSTORE2 chunk-manager constants for in-browser on-chain file uploads.
 *
 * These are an ADDITIVE COPY of the module-level constants currently living in
 * `components/explorer/CreateItemModal.tsx` (~lines 28–51). They are duplicated
 * here so the SDK-seam write helpers (`uploadOnchainFile`) can deploy the same
 * MockChunkedFile manager that CreateItemModal deploys, without importing from a
 * React component. CreateItemModal keeps its own copies for now; the two are
 * deduped in a later follow-up.
 *
 * `MockChunkedFile` is a minimal contract that holds an array of SSTORE2 chunk
 * addresses and exposes `chunkCount()` / `chunkAddress(index)` so the on-chain
 * `web3://` reader can reassemble the file.
 */
import type { Abi } from "viem";

/**
 * Upload size limits, derived from the MockChunkedFile gas profile.
 *
 * The manager constructor stores chunk addresses with one `_chunks.push()` per
 * chunk — a cold SSTORE (~22k gas) each — in a SINGLE deploy transaction, so the
 * whole deploy must fit one block. ~1,000 chunks ≈ 23M gas (comfortably under a
 * 30M block); beyond that the constructor risks out-of-gas *after* the user has
 * already paid for every chunk deploy, orphaning them with no recovery. We
 * therefore cap by CHUNK COUNT and derive the byte cap from it. Lifting this
 * (true 30MB+) needs a paged/batched manager — see docs/FUTURE_WORK.md
 * "Gas-test the on-chain upload cap".
 *
 * These are the DEFAULTS. A chain whose gas schedule cannot take them (Sepolia since
 * Glamsterdam: a push is ~112k gas there, a 24,000-byte chunk ~37.6M) gets smaller
 * numbers in `gasPolicy.ts`; read sizes through `gasPolicyFor(chainId)`, not here.
 */
export const CHUNK_SIZE = 24000;
export const MAX_CHUNKS = 1000;

/**
 * The address a storage deploy left behind, or a thrown error when it left nothing.
 *
 * A contract-creation receipt names a `contractAddress` even when the transaction
 * REVERTED (nodes derive it from sender + nonce), so the address alone proves
 * nothing. A reverted chunk deploy would hand the manager an address with no code;
 * the file record would then confirm on chain and never read back (the router
 * answers "Storage contract has no code"). Every chunk and manager receipt goes
 * through here before its address is used.
 */
export function deployedAddress(
  receipt: { status: "success" | "reverted"; contractAddress?: `0x${string}` | null; transactionHash?: `0x${string}` },
  what: string,
): `0x${string}` {
  if (receipt.status !== "success" || !receipt.contractAddress) {
    const why = receipt.status === "success" ? "created no contract" : "reverted";
    const tx = receipt.transactionHash ? ` (${receipt.transactionHash})` : "";
    throw new Error(
      `${what} was not deployed: its transaction ${why}${tx}. The upload stopped before anything was attested.`,
    );
  }
  return receipt.contractAddress;
}

export const MOCK_CHUNKED_FILE_ABI = [
  {
    inputs: [{ internalType: "address[]", name: "_chunks", type: "address[]" }],
    stateMutability: "nonpayable",
    type: "constructor",
  },
  {
    inputs: [{ internalType: "uint256", name: "index", type: "uint256" }],
    name: "chunkAddress",
    outputs: [{ internalType: "address", name: "", type: "address" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [],
    name: "chunkCount",
    outputs: [{ internalType: "uint256", name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
] as const satisfies Abi;

export const MOCK_CHUNKED_FILE_BYTECODE =
  "0x60806040523461013f57610274803803806100198161015a565b92833981019060208183031261013f578051906001600160401b03821161013f570181601f8201121561013f578051916001600160401b038311610144578260051b9160208061006a81860161015a565b80968152019382010191821161013f57602001915b81831061011f576000845b80518210156101115760009160018060a01b0360208260051b84010151168354680100000000000000008110156100fd57600181018086558110156100e957602085806001969752200190838060a01b0319825416179055019061008a565b634e487b7160e01b85526032600452602485fd5b634e487b7160e01b85526041600452602485fd5b60405160f490816101808239f35b82516001600160a01b038116810361013f5781526020928301920161007f565b600080fd5b634e487b7160e01b600052604160045260246000fd5b6040519190601f01601f191682016001600160401b038111838210176101445760405256fe6080806040526004361015601257600080fd5b60003560e01c9081632bfedae0146053575063f91f093714603257600080fd5b34604e576000366003190112604e576020600054604051908152f35b600080fd5b34604e576020366003190112604e576004359060005482101560a857600080527f290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563909101546001600160a01b03168152602090f35b634e487b7160e01b600052603260045260246000fdfea26469706673582212206ea2dc51d432b7722a3857f0e86c67aaa8fa760e9dee9a8bbd7f8fac66eade7f64736f6c634300081c0033";
