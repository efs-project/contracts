import { Transaction } from "ethers";
import { ProviderWrapper } from "hardhat/plugins";
import type { EIP1193Provider, RequestArguments } from "hardhat/types";
import { txGasCap } from "./deploy-lib/addresses";

/**
 * Keeps every transaction's gas limit at or under a chain's per-transaction cap
 * (deploy-lib/addresses.ts `txGasCap` — Humanode: 48,000,000, under the chain's own 52,000,000
 * because its eth_estimateGas can overshoot by about 10%). On every other chain it passes requests
 * through untouched.
 *
 * `extendProvider` wrappers sit BELOW hardhat's own account and gas wrappers, so what this sees
 * depends on the network config:
 *  - no `accounts` (the node signs): `eth_sendTransaction` arrives here and is clamped;
 *  - local `accounts` (hardhat signs): hardhat asks for `eth_estimateGas`, which is clamped, then
 *    sends `eth_sendRawTransaction`. A signed transaction can't be changed, so one whose gas
 *    limit is still above the cap (an explicit `gasLimit`, or a gas multiplier) is refused
 *    before it reaches the chain.
 */
export class TxGasCapProvider extends ProviderWrapper {
  // null = chain id not read yet; undefined = this chain has no cap.
  private cap: bigint | undefined | null = null;

  constructor(
    provider: EIP1193Provider,
    private readonly warn: (line: string) => void = console.warn,
  ) {
    super(provider);
  }

  private async chainCap(): Promise<bigint | undefined> {
    if (this.cap === null) {
      const chainId = Number(await this._wrappedProvider.request({ method: "eth_chainId" }));
      const cap = txGasCap(chainId);
      this.cap = cap === undefined ? undefined : BigInt(cap);
    }
    return this.cap;
  }

  public async request(args: RequestArguments): Promise<unknown> {
    const { method } = args;
    if (method !== "eth_sendTransaction" && method !== "eth_estimateGas" && method !== "eth_sendRawTransaction") {
      return this._wrappedProvider.request(args);
    }
    const cap = await this.chainCap();
    if (cap === undefined) return this._wrappedProvider.request(args);

    if (method === "eth_estimateGas") {
      const estimate = BigInt((await this._wrappedProvider.request(args)) as string);
      if (estimate <= cap) return `0x${estimate.toString(16)}`;
      this.warn(`[gas-cap] gas estimate ${estimate} is above this chain's cap; using ${cap}.`);
      return `0x${cap.toString(16)}`;
    }

    if (method === "eth_sendRawTransaction") {
      const [raw] = args.params as [string];
      const gasLimit = Transaction.from(raw).gasLimit;
      if (gasLimit > cap) {
        throw new Error(
          `[gas-cap] refusing a signed transaction with gas limit ${gasLimit}: this chain's cap is ${cap}. ` +
            `A signed transaction can't be clamped; send it again with a gas limit at or under the cap.`,
        );
      }
      return this._wrappedProvider.request(args);
    }

    const [tx, ...rest] = args.params as [Record<string, unknown>, ...unknown[]];
    let gas = BigInt(
      (tx.gas ?? (await this._wrappedProvider.request({ method: "eth_estimateGas", params: [tx] }))) as string,
    );
    if (gas > cap) {
      this.warn(`[gas-cap] transaction gas limit ${gas} is above this chain's cap; sending with ${cap}.`);
      gas = cap;
    }
    return this._wrappedProvider.request({
      method,
      params: [{ ...tx, gas: `0x${gas.toString(16)}` }, ...rest],
    });
  }
}
