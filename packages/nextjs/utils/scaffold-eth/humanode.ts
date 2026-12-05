import { hexToBigInt, hexToNumber, isHex, numberToHex } from "viem";
import type { Hex } from "viem";

/**
 * Humanode support for the Explorer: the two chain ids, and the fee every write on them must bid.
 *
 * This file imports nothing from the scaffold-eth barrel, because scaffold.config.ts imports it.
 * The chain ids match packages/hardhat/deploy-lib/addresses.ts and the ethereum-lists chain registry.
 */
export const HUMANODE_MAINNET_CHAIN_ID = 5234;
export const HUMANODE_TESTNET5_CHAIN_ID = 14853;

export function isHumanodeChainId(chainId: number | undefined): boolean {
  return chainId === HUMANODE_MAINNET_CHAIN_ID || chainId === HUMANODE_TESTNET5_CHAIN_ID;
}

export class HumanodeFeePinError extends Error {
  override name = "HumanodeFeePinError";
}

/**
 * The fees a Humanode transaction bids: the latest block's base fee as the cap and no tip.
 *
 * Humanode's base fee is fixed (715,000 gwei on 2026-12-04, changed only by runtime upgrades) and
 * a transaction priced below it is never mined. Its fee quotes can't be trusted for that:
 * eth_feeHistory gives a lower next-block base fee after an empty block. So the bid is taken from
 * the block itself, and nothing is sent when the block has no base fee to take.
 */
export function humanodeFeeFields(latestBaseFeePerGas: unknown): {
  type: "0x2";
  maxFeePerGas: Hex;
  maxPriorityFeePerGas: "0x0";
} {
  if (typeof latestBaseFeePerGas !== "string" || !isHex(latestBaseFeePerGas) || latestBaseFeePerGas === "0x") {
    throw new HumanodeFeePinError(
      "Can't price a Humanode transaction: the latest block has no base fee, so nothing was sent.",
    );
  }
  return {
    type: "0x2",
    maxFeePerGas: numberToHex(hexToBigInt(latestBaseFeePerGas)),
    maxPriorityFeePerGas: "0x0",
  };
}

/** A copy of an `eth_sendTransaction` request with Humanode's fees in place of any the caller set. */
export function pinHumanodeFees(
  transaction: Record<string, unknown>,
  latestBaseFeePerGas: unknown,
): Record<string, unknown> {
  const pinned: Record<string, unknown> = { ...transaction, ...humanodeFeeFields(latestBaseFeePerGas) };
  delete pinned.gasPrice;
  return pinned;
}

type Eip1193Request = (args: { method: string; params?: unknown }) => Promise<unknown>;

const pinnedProviders = new WeakMap<object, object>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function transactionChainId(request: Eip1193Request, transaction: Record<string, unknown>) {
  const chainId = isHex(transaction.chainId) ? transaction.chainId : await request({ method: "eth_chainId" });
  if (typeof chainId === "number") return chainId;
  return isHex(chainId) ? hexToNumber(chainId) : undefined;
}

/**
 * Wraps a wallet's EIP-1193 provider so that every `eth_sendTransaction` on a Humanode chain bids
 * `humanodeFeeFields`. Other methods and other chains pass through untouched.
 *
 * wagmiConnectors.tsx applies this to every connector's `getProvider`, and every wallet write in
 * the app (wagmi's writeContract, the wallet client's sendTransaction / writeContract, and the
 * burner) reaches the wallet through that provider. The only writes that don't are the faucet
 * top-ups, which run on the local fork and the devnet only (`isFundableForkChainId`).
 */
export function withHumanodeFeePin<TProvider>(provider: TProvider): TProvider {
  if (!isRecord(provider) || typeof provider.request !== "function") return provider;
  const cached = pinnedProviders.get(provider);
  if (cached) return cached as TProvider;

  const target = provider as Record<string, unknown> & { request: Eip1193Request };
  const forward: Eip1193Request = args => target.request(args);
  const request: Eip1193Request = async args => {
    const params = args.params;
    if (args.method !== "eth_sendTransaction" || !Array.isArray(params) || !isRecord(params[0])) {
      return forward(args);
    }
    const transaction = params[0];
    if (!isHumanodeChainId(await transactionChainId(forward, transaction))) return forward(args);
    const block = await forward({ method: "eth_getBlockByNumber", params: ["latest", false] });
    const pinned = pinHumanodeFees(transaction, isRecord(block) ? block.baseFeePerGas : undefined);
    return forward({ ...args, params: [pinned, ...params.slice(1)] });
  };

  // Methods are bound to the real provider (some keep private state), once each, so that
  // `provider.on === provider.on` still holds for code that compares them.
  const bound = new WeakMap<object, unknown>();
  const pinned = new Proxy(target, {
    get(object, property) {
      if (property === "request") return request;
      const value = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      if (!bound.has(value)) bound.set(value, value.bind(object));
      return bound.get(value);
    },
  });
  pinnedProviders.set(provider, pinned);
  return pinned as TProvider;
}
