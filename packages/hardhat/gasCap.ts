import { ProviderWrapper } from "hardhat/plugins";
import type { EIP1193Provider, RequestArguments } from "hardhat/types";
import { txGasCap } from "./deploy-lib/addresses";

/**
 * Clamps the gas limit of every transaction on a chain that has a per-transaction cap
 * (deploy-lib/addresses.ts `txGasCap` — Humanode: 48,000,000, under the chain's own 52,000,000
 * because its eth_estimateGas can overshoot by about 10%). Wraps hardhat's provider, so it covers
 * every sender: ethers signers, hardhat-deploy, tasks and scripts. On every other chain it passes
 * requests through untouched.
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

  public async request(args: RequestArguments): Promise<unknown> {
    if (args.method !== "eth_sendTransaction") return this._wrappedProvider.request(args);
    if (this.cap === null) {
      const chainId = Number(await this._wrappedProvider.request({ method: "eth_chainId" }));
      const cap = txGasCap(chainId);
      this.cap = cap === undefined ? undefined : BigInt(cap);
    }
    if (this.cap === undefined) return this._wrappedProvider.request(args);

    const [tx, ...rest] = args.params as [Record<string, unknown>, ...unknown[]];
    let gas = BigInt(
      (tx.gas ?? (await this._wrappedProvider.request({ method: "eth_estimateGas", params: [tx] }))) as string,
    );
    if (gas > this.cap) {
      this.warn(`[gas-cap] transaction gas limit ${gas} is above this chain's cap; sending with ${this.cap}.`);
      gas = this.cap;
    }
    return this._wrappedProvider.request({
      method: args.method,
      params: [{ ...tx, gas: `0x${gas.toString(16)}` }, ...rest],
    });
  }
}
