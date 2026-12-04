import { expect } from "chai";
import {
  DEVNET_CHAIN_ID,
  HUMANODE_MAINNET_CHAIN_ID,
  HUMANODE_TESTNET5_CHAIN_ID,
  HUMANODE_TX_GAS_CAP,
  LOCAL_FORK_CHAIN_ID,
  SAFE_SINGLETON_FACTORY,
  SEPOLIA_CHAIN_ID,
  isForkChain,
  txGasCap,
} from "../deploy-lib/addresses";
import { eoaCeremonyAllowed } from "../deploy-lib/orchestrate";
import { TxGasCapProvider } from "../gasCap";

// The two rules the deploy applies on a Humanode chain id beyond address selection: when the EOA
// path may register schemas and bootstrap, and the per-transaction gas cap.

const HUMANODE = [HUMANODE_MAINNET_CHAIN_ID, HUMANODE_TESTNET5_CHAIN_ID];

describe("EOA ceremony rule", function () {
  const original = process.env.EFS_EOA_CEREMONY;
  afterEach(function () {
    if (original === undefined) delete process.env.EFS_EOA_CEREMONY;
    else process.env.EFS_EOA_CEREMONY = original;
  });

  it("is open on the fork chains and closed on Sepolia and mainnet whatever the switch says", function () {
    for (const flag of [undefined, "1"]) {
      if (flag === undefined) delete process.env.EFS_EOA_CEREMONY;
      else process.env.EFS_EOA_CEREMONY = flag;
      expect(eoaCeremonyAllowed(LOCAL_FORK_CHAIN_ID)).to.equal(true);
      expect(eoaCeremonyAllowed(DEVNET_CHAIN_ID)).to.equal(true);
      expect(eoaCeremonyAllowed(SEPOLIA_CHAIN_ID)).to.equal(false);
      expect(eoaCeremonyAllowed(1)).to.equal(false);
    }
    expect(isForkChain(SEPOLIA_CHAIN_ID)).to.equal(false);
  });

  it("opens on a Humanode chain id only with EFS_EOA_CEREMONY=1", function () {
    for (const chainId of HUMANODE) {
      delete process.env.EFS_EOA_CEREMONY;
      expect(eoaCeremonyAllowed(chainId)).to.equal(false);
      process.env.EFS_EOA_CEREMONY = "true";
      expect(eoaCeremonyAllowed(chainId)).to.equal(false);
      process.env.EFS_EOA_CEREMONY = "1";
      expect(eoaCeremonyAllowed(chainId)).to.equal(true);
    }
  });
});

describe("transaction gas cap", function () {
  function fake(chainId: number, estimate = "0x5208") {
    const calls: { method: string; params?: unknown }[] = [];
    const provider = {
      request: async (args: { method: string; params?: unknown }) => {
        calls.push(args);
        if (args.method === "eth_chainId") return `0x${chainId.toString(16)}`;
        if (args.method === "eth_estimateGas") return estimate;
        return "0xhash";
      },
    };
    const warnings: string[] = [];
    const capped = new TxGasCapProvider(provider as any, line => warnings.push(line));
    const sentGas = () => {
      const sent = calls.filter(c => c.method === "eth_sendTransaction").pop();
      return (sent!.params as { gas?: string }[])[0].gas;
    };
    return { capped, calls, warnings, sentGas };
  }
  const hex = (n: number) => `0x${n.toString(16)}`;

  it("caps Humanode at 48,000,000 and nothing else", function () {
    for (const chainId of HUMANODE) expect(txGasCap(chainId)).to.equal(48_000_000);
    for (const chainId of [SEPOLIA_CHAIN_ID, LOCAL_FORK_CHAIN_ID, DEVNET_CHAIN_ID, 1]) {
      expect(txGasCap(chainId)).to.equal(undefined);
    }
  });

  it("passes every transaction through untouched on a chain without a cap", async function () {
    const { capped, calls } = fake(SEPOLIA_CHAIN_ID);
    const request = { method: "eth_sendTransaction", params: [{ gas: hex(60_000_000) }] };
    await capped.request(request);
    expect(calls.pop()).to.equal(request);
    expect(calls.some(c => c.method === "eth_estimateGas")).to.equal(false);
  });

  it("clamps a gas limit above the cap and says so", async function () {
    const { capped, warnings, sentGas } = fake(HUMANODE_TESTNET5_CHAIN_ID);
    await capped.request({ method: "eth_sendTransaction", params: [{ gas: hex(52_000_000) }] });
    expect(sentGas()).to.equal(hex(HUMANODE_TX_GAS_CAP));
    expect(warnings).to.have.length(1);
  });

  it("leaves a gas limit at or under the cap alone", async function () {
    const { capped, warnings, sentGas } = fake(HUMANODE_MAINNET_CHAIN_ID);
    await capped.request({ method: "eth_sendTransaction", params: [{ gas: hex(HUMANODE_TX_GAS_CAP) }] });
    expect(sentGas()).to.equal(hex(HUMANODE_TX_GAS_CAP));
    await capped.request({ method: "eth_sendTransaction", params: [{ gas: hex(8_900_000) }] });
    expect(sentGas()).to.equal(hex(8_900_000));
    expect(warnings).to.have.length(0);
  });

  it("estimates a missing gas limit itself, then clamps the estimate", async function () {
    const { capped, sentGas } = fake(HUMANODE_TESTNET5_CHAIN_ID, hex(50_000_000));
    await capped.request({ method: "eth_sendTransaction", params: [{ to: SAFE_SINGLETON_FACTORY }] });
    expect(sentGas()).to.equal(hex(HUMANODE_TX_GAS_CAP));
  });

  it("does not touch other requests", async function () {
    const { capped, calls } = fake(HUMANODE_TESTNET5_CHAIN_ID);
    const request = { method: "eth_call", params: [{ gas: hex(60_000_000) }, "latest"] };
    await capped.request(request);
    expect(calls).to.deep.equal([request]);
  });
});
