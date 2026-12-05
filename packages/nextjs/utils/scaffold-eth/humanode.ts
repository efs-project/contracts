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

/** The send methods a wallet client may use; viem falls back to `wallet_sendTransaction`. */
const SEND_METHODS = new Set(["eth_sendTransaction", "wallet_sendTransaction"]);

/**
 * Wraps a wallet's EIP-1193 provider so that every send on a Humanode chain bids
 * `humanodeFeeFields`. Other methods and other chains pass through untouched.
 *
 * The wrapper is a Proxy over an empty object that forwards to the real provider, never a Proxy
 * over the provider itself: a frozen provider (or one whose `request` can't be redefined) would
 * make a Proxy over it throw on every read of `request`.
 */
export function withHumanodeFeePin<TProvider>(provider: TProvider): TProvider {
  if (!isRecord(provider) || typeof provider.request !== "function") return provider;
  const cached = pinnedProviders.get(provider);
  if (cached) return cached as TProvider;

  const target = provider as Record<string, unknown> & { request: Eip1193Request };
  const forward: Eip1193Request = args => target.request(args);
  const request: Eip1193Request = async args => {
    const params = args.params;
    if (!SEND_METHODS.has(args.method) || !Array.isArray(params) || !isRecord(params[0])) {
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
  const pinned = new Proxy(
    {},
    {
      get(_shadow, property) {
        if (property === "request") return request;
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (!bound.has(value)) bound.set(value, value.bind(target));
        return bound.get(value);
      },
      has: (_shadow, property) => Reflect.has(target, property),
      set: (_shadow, property, value) => Reflect.set(target, property, value, target),
    },
  );
  pinnedProviders.set(provider, pinned);
  return pinned as TProvider;
}

type ConnectorLike = { getProvider(parameters?: { chainId?: number }): Promise<unknown> };
// wagmi's CreateConnectorFn, loosely: the config wagmi passes in is opaque here.
type CreateConnectorLike = (config: any) => ConnectorLike;

/**
 * Hands wagmi each connector with its provider wrapped by `withHumanodeFeePin`, when Humanode is
 * enabled; otherwise the connectors are returned as they are.
 *
 * Every wallet write in the app (wagmi's writeContract, the wallet client's sendTransaction /
 * writeContract, the burner) reaches the wallet through `connector.getProvider()`. Two other routes
 * exist, and both are closed when Humanode is on:
 *   - wagmi also builds its own connectors for the wallets a browser announces (EIP-6963), which
 *     would skip this wrapping. `multiInjectedProviderDiscovery(enabled)` turns that off, so
 *     MetaMask and the rest connect through RainbowKit's wrapped connectors instead.
 *   - the faucet top-ups build their own clients, but run only on the local fork and the devnet.
 */
export function pinConnectorFees<TCreate extends CreateConnectorLike>(
  connectors: readonly TCreate[],
  enabled: boolean,
): TCreate[] {
  if (!enabled) return [...connectors];
  return connectors.map(
    createConnector =>
      ((config: Parameters<TCreate>[0]) => {
        const connector = createConnector(config);
        return {
          ...connector,
          async getProvider(this: unknown, parameters?: { chainId?: number }) {
            return withHumanodeFeePin(await connector.getProvider.call(this, parameters));
          },
        };
      }) as TCreate,
  );
}

/** wagmi's EIP-6963 wallet discovery: off when Humanode is enabled (see `pinConnectorFees`). */
export function multiInjectedProviderDiscovery(humanodeEnabled: boolean): boolean {
  return !humanodeEnabled;
}
