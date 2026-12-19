import { expect } from "chai";
import { Transaction, ZeroAddress } from "ethers";
import { defaultHardhatNetworkHdAccountsConfigParams } from "hardhat/internal/core/config/default-config";
import { applyProviderWrappers } from "hardhat/internal/core/providers/construction";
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
import { eoaCeremonyAllowed, ownershipTarget } from "../deploy-lib/orchestrate";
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

describe("ownership target", function () {
  const SAFE = "0x1111111111111111111111111111111111111111";
  const refused = (env: string | undefined, chainId: number, name: string) =>
    expect(() => ownershipTarget(env, chainId, name)).to.throw(/EFS_SAFE_ADDRESS is unset\/zero\/invalid/);

  it("on a Humanode chain id: unset keeps the deployer; empty, zero or junk is refused; a Safe is checked", function () {
    for (const chainId of HUMANODE) {
      for (const name of ["humanode", "hardhat", "unknown", "humanodeLocal"]) {
        expect(ownershipTarget(undefined, chainId, name)).to.deep.equal({ kind: "keep-deployer" });
        refused("", chainId, name);
        refused(ZeroAddress, chainId, name);
        refused("0x1234", chainId, name);
        expect(ownershipTarget(SAFE, chainId, name)).to.deep.equal({ kind: "safe", address: SAFE, checkIsSafe: true });
      }
    }
  });

  it("on Sepolia and mainnet: anything but an address is refused, and the Safe is checked", function () {
    for (const [chainId, name] of [
      [SEPOLIA_CHAIN_ID, "sepolia"],
      [1, "mainnet"],
    ] as const) {
      refused(undefined, chainId, name);
      refused("", chainId, name);
      refused(ZeroAddress, chainId, name);
      expect(ownershipTarget(SAFE, chainId, name)).to.deep.equal({ kind: "safe", address: SAFE, checkIsSafe: true });
    }
  });

  it("on the fork chains: a stand-in signer unless a Safe is named, which is not probed", function () {
    for (const chainId of [LOCAL_FORK_CHAIN_ID, DEVNET_CHAIN_ID]) {
      expect(ownershipTarget(undefined, chainId, "localhost")).to.deep.equal({ kind: "rehearsal-signer" });
      expect(ownershipTarget("", chainId, "localhost")).to.deep.equal({ kind: "rehearsal-signer" });
      expect(ownershipTarget(SAFE, chainId, "localhost")).to.deep.equal({
        kind: "safe",
        address: SAFE,
        checkIsSafe: false,
      });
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

  it("clamps a gas estimate above the cap and passes one under it through", async function () {
    const over = fake(HUMANODE_TESTNET5_CHAIN_ID, hex(50_000_000));
    expect(await over.capped.request({ method: "eth_estimateGas", params: [{}] })).to.equal(hex(HUMANODE_TX_GAS_CAP));
    expect(over.warnings).to.have.length(1);
    const under = fake(HUMANODE_TESTNET5_CHAIN_ID, hex(8_900_000));
    expect(await under.capped.request({ method: "eth_estimateGas", params: [{}] })).to.equal(hex(8_900_000));
    expect(under.warnings).to.have.length(0);
    const uncapped = fake(SEPOLIA_CHAIN_ID, hex(50_000_000));
    expect(await uncapped.capped.request({ method: "eth_estimateGas", params: [{}] })).to.equal(hex(50_000_000));
  });

  // Unsigned is enough: the check reads only the gas limit, and no key is needed to build one.
  const rawWithGas = (gasLimit: number) =>
    Transaction.from({ type: 2, chainId: HUMANODE_TESTNET5_CHAIN_ID, gasLimit, to: SAFE_SINGLETON_FACTORY })
      .unsignedSerialized;

  it("refuses a signed transaction above the cap before it reaches the chain", async function () {
    const { capped, calls } = fake(HUMANODE_TESTNET5_CHAIN_ID);
    let error: Error | undefined;
    try {
      await capped.request({ method: "eth_sendRawTransaction", params: [rawWithGas(HUMANODE_TX_GAS_CAP + 1)] });
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).to.match(/refusing a signed transaction with gas limit 48000001/);
    expect(calls.some(c => c.method === "eth_sendRawTransaction")).to.equal(false);
  });

  it("sends a signed transaction at the cap, and any signed transaction on a chain without one", async function () {
    const humanode = fake(HUMANODE_MAINNET_CHAIN_ID);
    await humanode.capped.request({ method: "eth_sendRawTransaction", params: [rawWithGas(HUMANODE_TX_GAS_CAP)] });
    expect(humanode.calls.filter(c => c.method === "eth_sendRawTransaction")).to.have.length(1);
    const sepolia = fake(SEPOLIA_CHAIN_ID);
    await sepolia.capped.request({ method: "eth_sendRawTransaction", params: [rawWithGas(60_000_000)] });
    expect(sepolia.calls.filter(c => c.method === "eth_sendRawTransaction")).to.have.length(1);
  });

  // The whole hardhat stack for a network with local accounts, as hardhat builds it: the extender
  // wraps the node, and hardhat's account, gas and chain id wrappers go on top. The wallet signs, so
  // the chain only ever sees eth_sendRawTransaction.
  describe("under hardhat's local-account wrappers", function () {
    function stack(estimate: number) {
      const raws: string[] = [];
      const node = {
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          switch (method) {
            case "eth_chainId":
              return hex(HUMANODE_TESTNET5_CHAIN_ID);
            case "net_version":
              return String(HUMANODE_TESTNET5_CHAIN_ID);
            case "eth_getTransactionCount":
              return "0x0";
            case "eth_estimateGas":
              return hex(estimate);
            case "eth_sendRawTransaction":
              raws.push((params as string[])[0]);
              return `0x${"11".repeat(32)}`;
            default:
              throw new Error(`unexpected ${method}`);
          }
        },
      };
      const netConfig = {
        url: "http://127.0.0.1:1",
        chainId: HUMANODE_TESTNET5_CHAIN_ID,
        accounts: { ...defaultHardhatNetworkHdAccountsConfigParams, count: 1 },
        gas: "auto",
        gasMultiplier: 1,
        gasPrice: 715_000_000_000_000,
        httpHeaders: {},
        timeout: 1_000,
      };
      const capped = new TxGasCapProvider(node as any, () => undefined);
      const provider = applyProviderWrappers(capped, netConfig as any, [() => capped as any]);
      return { provider, raws };
    }

    it("signs an over-cap estimate at the cap", async function () {
      const { provider, raws } = stack(50_000_000);
      const [from] = (await provider.request({ method: "eth_accounts" })) as string[];
      await provider.request({ method: "eth_sendTransaction", params: [{ from, to: SAFE_SINGLETON_FACTORY }] });
      expect(raws).to.have.length(1);
      expect(Transaction.from(raws[0]).gasLimit).to.equal(BigInt(HUMANODE_TX_GAS_CAP));
    });

    it("refuses an explicit over-cap gas limit instead of sending it", async function () {
      const { provider, raws } = stack(21_000);
      const [from] = (await provider.request({ method: "eth_accounts" })) as string[];
      let error: Error | undefined;
      try {
        await provider.request({
          method: "eth_sendTransaction",
          params: [{ from, to: SAFE_SINGLETON_FACTORY, gas: hex(50_000_000) }],
        });
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).to.match(/refusing a signed transaction/);
      expect(raws).to.have.length(0);
    });
  });
});
