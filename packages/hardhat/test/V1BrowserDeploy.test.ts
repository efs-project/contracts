// The Explorer's in-browser v1 deploy (ADR-0072), run here against the in-process Hardhat chain.
//
// The engine lives in packages/nextjs/lib/v1deploy and talks viem; these tests drive it over
// Hardhat's provider with a fresh throwaway key, exactly as the browser does over an RPC URL.
// They also pin the copies the browser keeps (schemas, bootstrap tree, ABI fragments, the code
// bundle) to the contracts, so the two can't drift.

import "./helpers/nextjsPaths";
import { expect } from "chai";
import * as fs from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import * as path from "path";
import { artifacts, ethers, network } from "hardhat";
import {
  type AbiFunction,
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  http,
  parseEther,
  sha256,
  toFunctionSelector,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BOOTSTRAP_SCAFFOLDING as LIB_BOOTSTRAP } from "../deploy-lib/orchestrate";
import { RESOLVERS as LIB_RESOLVERS, SCHEMAS as LIB_SCHEMAS } from "../deploy-lib/schemas";
import { V1_DEPLOY_BUNDLE_PATH, buildV1DeployBundle, serializeBundle } from "../scripts/generateV1DeployBundle";
import * as abis from "../../nextjs/lib/v1deploy/abis";
import type { V1DeployBundle } from "../../nextjs/lib/v1deploy/bundle";
import {
  CANCELLED,
  DeployStopped,
  type EngineContext,
  buildSteps,
  ownerRoles,
  refundAll,
  OP_GAS_PRICE_ORACLE,
  runSteps,
} from "../../nextjs/lib/v1deploy/engine";
import { type DeployPlan, buildDeployPlan } from "../../nextjs/lib/v1deploy/plan";
import { DEMO_FILES, demoContentSteps } from "../../nextjs/lib/v1deploy/demo";
import { deployerLensHolds, planForRecord } from "../../nextjs/lib/v1deploy/provenance";
import { recordFromPlan } from "../../nextjs/lib/v1deploy/record";
import * as web from "../../nextjs/lib/v1deploy/schemas";
import { verifyDeployment } from "../../nextjs/lib/v1deploy/verify";

// The whole renounced deploy, measured on this chain. The deploy page quotes funding from
// V1_DEPLOY_GAS_BUDGET; this test fails if a real run needs more than it.
import {
  V1_DEMO_CONTENT_GAS_BUDGET,
  V1_DEPLOY_GAS_BUDGET,
  V1_DEPLOY_MAX_TX_GAS,
  V1_ROUTER_CREATION_GAS,
  fundingMinimum,
  fundingQuote,
  scaledBudgets,
} from "../../nextjs/lib/v1deploy/budget";
import { PRICE_CHECK_DEPLOYER, checkDeployPrice } from "../../nextjs/lib/v1deploy/priceCheck";

const chain = defineChain({
  id: 31337,
  name: "Hardhat",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://unused.invalid"] } },
});

function clients(privateKey = generatePrivateKey()) {
  const transport = custom(network.provider);
  const account = privateKeyToAccount(privateKey);
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 10 });
  const walletClient = createWalletClient({ chain, transport, account, pollingInterval: 10 });
  return { account, publicClient, walletClient };
}

async function fund(address: string, eth = "20") {
  const [funder] = await ethers.getSigners();
  await (await funder.sendTransaction({ to: address, value: parseEther(eth) })).wait();
}

async function context(
  bundle: V1DeployBundle,
  plan: DeployPlan,
  c: ReturnType<typeof clients>,
  txs: `0x${string}`[] = [],
) {
  const gas = { used: 0n };
  const ctx: EngineContext = {
    plan,
    bundle,
    publicClient: c.publicClient as any,
    walletClient: c.walletClient as any,
    log: () => {},
    onSent: h => {
      txs.push(h);
    },
    onReceipt: r => {
      gas.used += r.gasUsed;
    },
  };
  return { ctx, gas, txs };
}

/** A renounced deploy from a fresh funded key, with its tx list. */
async function fullDeploy(bundle: V1DeployBundle) {
  const c = clients();
  await fund(c.account.address);
  const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
  const run = await context(bundle, plan, c);
  await runSteps(run.ctx, buildSteps(plan, { ownership: "renounce" }));
  return { c, plan, ...run, record: recordFromPlan(plan, { ownership: "renounce", demoContent: false, txs: run.txs }) };
}

describe("V1 browser deploy (ADR-0072)", function () {
  this.timeout(240_000);
  let bundle: V1DeployBundle;

  before(async function () {
    if (network.name !== "hardhat") this.skip();
    bundle = (await buildV1DeployBundle()) as unknown as V1DeployBundle;
  });

  describe("networks kept in the browser", () => {
    it("never replace a chain this build ships, whatever is stored", async () => {
      const store: Record<string, string> = {};
      const g = globalThis as { window?: unknown };
      const before = g.window;
      g.window = {
        localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => (store[k] = v) },
      };
      try {
        const nets = await import("../../nextjs/utils/efs/customNetworks");
        const deployed = (await import("../../nextjs/contracts/deployedContracts")).default;
        const external = (await import("../../nextjs/contracts/externalContracts")).default;
        const shipped = new Set([...Object.keys(deployed), ...Object.keys(external)].map(Number));
        expect([...shipped].filter(id => !nets.RESERVED_CHAIN_IDS.has(id))).to.deep.equal([]);

        const deployer = privateKeyToAccount(generatePrivateKey()).address;
        const entry = (chainId: number) => ({
          chainId,
          name: "x",
          rpcUrl: "http://127.0.0.1:8612",
          currencySymbol: "ETH",
          record: recordFromPlan(buildDeployPlan({ bundle, chainId, deployer, startNonce: 0 }), {
            ownership: "renounce",
            demoContent: false,
          }),
        });
        // The control: the same entry on a free chain id loads.
        store[nets.CUSTOM_NETWORKS_KEY] = JSON.stringify([entry(777123)]);
        expect(nets.loadCustomNetworks().map(n => n.chainId)).to.deep.equal([777123]);
        const links = await import("../../nextjs/utils/scaffold-eth/networks");
        const saved = nets.loadCustomNetworks()[0];
        expect(links.getBlockExplorerAddressLink(nets.toViemChain(saved), deployer)).to.equal("");
        const explorer = "https://explorer.example";
        nets.upsertCustomNetwork({ ...saved, blockExplorerUrl: explorer });
        expect(links.getBlockExplorerTxLink(saved.chainId, "0x123")).to.equal(explorer + "/tx/0x123");
        expect(nets.toViemChain({ ...saved, chainId: 22222 }).nativeCurrency.decimals).to.equal(9);
        expect(nets.toViemChain({ ...saved, chainId: 10 }).testnet).not.to.equal(true);
        nets.updateDeploymentLenses(saved.rpcUrl, saved.record, [deployer]);
        expect(nets.customNetworkFor(saved.chainId)?.lenses).to.deep.equal([deployer]);
        // An earlier verification must not change a replacement RPC or a newer refund history.
        nets.updateDeploymentLenses(saved.rpcUrl + "/old", saved.record, []);
        nets.updateDeploymentLenses(saved.rpcUrl, { ...saved.record, txs: [] }, []);
        expect(nets.customNetworkFor(saved.chainId)?.lenses).to.deep.equal([deployer]);
        nets.removeCustomNetwork(saved.chainId);
        nets.updateDeploymentLenses(saved.rpcUrl, saved.record, [deployer]);
        expect(nets.customNetworkFor(saved.chainId)).to.equal(undefined);
        store[nets.CUSTOM_NETWORKS_KEY] = JSON.stringify([...nets.RESERVED_CHAIN_IDS].map(entry));
        expect(nets.loadCustomNetworks()).to.deep.equal([]);
        store[nets.CUSTOM_NETWORKS_KEY] = "{not json";
        expect(nets.loadCustomNetworks()).to.deep.equal([]);
      } finally {
        g.window = before;
      }
    });
  });

  describe("the deploy key after its refund", () => {
    const g = globalThis as { window?: unknown };
    const before = g.window;
    beforeEach(() => {
      const store = new Map<string, string>();
      g.window = {
        localStorage: {
          get length() {
            return store.size;
          },
          key: (i: number) => [...store.keys()][i] ?? null,
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
      };
    });
    afterEach(() => {
      g.window = before;
    });

    it("refuses an old tab after a session advances or is forgotten", async () => {
      const { newSession, listSessions, saveSession, destroySession } = await import(
        "../../nextjs/lib/v1deploy/session"
      );
      const { withKeyLock, settleSession } = await import("../../nextjs/lib/v1deploy/browser");
      const s = newSession({
        chainId: 31337,
        rpcUrl: "http://unused.invalid",
        name: "Hardhat",
        currencySymbol: "ETH",
        demoContent: false,
      });
      const [old] = listSessions();
      s.deployed = true;
      s.refundedAt = "1";
      saveSession(s);
      const [staleRefund] = listSessions();
      s.txs.push("0x1234");
      s.refundedAt = "2";
      saveSession(s);
      const client = { getChainId: async () => 31337, getBlockNumber: async () => 4n, getBalance: async () => 10n };
      await settleSession(staleRefund, client as any).catch(() => undefined);
      expect(listSessions()[0].txs).to.deep.equal(s.txs);
      const canRun = (snapshot: typeof s) => withKeyLock(snapshot, async () => true).catch(() => false);
      expect(await canRun(old)).to.equal(false);
      expect(await canRun(s)).to.equal(true);
      destroySession(s.address);
      expect(await canRun(s)).to.equal(false);
    });

    it("keeps new money seen by an overlapping poll while the old one checks the deadline", async () => {
      const { newSession, listSessions } = await import("../../nextjs/lib/v1deploy/session");
      const { markRefunded, settleSession } = await import("../../nextjs/lib/v1deploy/browser");
      const s = newSession({
        chainId: 31337,
        rpcUrl: "http://unused.invalid",
        name: "Hardhat",
        currencySymbol: "ETH",
        demoContent: false,
      });
      markRefunded(s, 1n, { left: 0n, allowedLeft: 0n });
      const client = { getChainId: async () => 31337, getBlockNumber: async () => 4n, getBalance: async () => 10n };
      const slow = {
        ...client,
        getBalance: async () => 0n,
        getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
          if (blockNumber === 4n) expect(await settleSession(s, client as any)).to.equal("funded");
          return { timestamp: blockNumber * 86400n };
        },
      };
      const state = await settleSession(s, slow as any).catch((e: Error) => e.message);
      expect(state).not.to.equal("deleted");
      expect(listSessions()).to.have.length(1);
      expect(listSessions()[0].refundedAt).to.equal(undefined);
    });

    it("detects a late transfer even if it fits inside the original fee reserve", async () => {
      const { newSession, listSessions } = await import("../../nextjs/lib/v1deploy/session");
      const { markRefunded, settleSession } = await import("../../nextjs/lib/v1deploy/browser");
      const s = newSession({
        chainId: 31337,
        rpcUrl: "http://unused.invalid",
        name: "Hardhat",
        currencySymbol: "ETH",
        demoContent: false,
      });
      markRefunded(s, 1n, { left: 10n, allowedLeft: 20n });
      const client = { getChainId: async () => 31337, getBlockNumber: async () => 4n, getBalance: async () => 11n };
      expect(await settleSession(listSessions()[0], client as any)).to.equal("funded");
      expect(listSessions()[0].refundedAt).to.equal(undefined);
    });

    it("fills the refund field once per connected wallet, so it can be cleared", async () => {
      const { refundFieldFor } = await import("../../nextjs/lib/v1deploy/session");
      const [a, b, typed] = ["0xaaaa", "0xbbbb", "0xcccc"];
      expect(refundFieldFor("", undefined, a)).to.equal(a); // first connect fills it
      expect(refundFieldFor("", a, a)).to.equal(""); // cleared by the person: stays clear
      expect(refundFieldFor(typed, a, a)).to.equal(typed); // typed: kept
      expect(refundFieldFor(a, a, b)).to.equal(b); // still the old wallet's: follows the new one
      expect(refundFieldFor(typed, a, b)).to.equal(typed); // typed: a new wallet doesn't overwrite it
      expect(refundFieldFor("", a, b)).to.equal(b);
      expect(refundFieldFor(typed, a, undefined)).to.equal(typed); // disconnect changes nothing
    });

    it("replaces the network the person agreed to until a save succeeds", async () => {
      const { newSession, listSessions, maySaveOver, savedNetwork } = await import("../../nextjs/lib/v1deploy/session");
      const [, previous, stranger] = await ethers.getSigners();
      const s = newSession({
        chainId: 777001,
        rpcUrl: "http://unused.invalid",
        name: "x",
        currencySymbol: "ETH",
        demoContent: false,
        replaceDeployer: previous.address as `0x${string}`,
      });
      expect(maySaveOver(s, undefined)).to.equal(true);
      expect(maySaveOver(s, s.address.toLowerCase())).to.equal(true);
      // A first save that failed or never ran: the agreed one may still be replaced, a later save too.
      expect(maySaveOver(s, previous.address)).to.equal(true);
      expect(maySaveOver(s, previous.address)).to.equal(true);
      expect(maySaveOver(s, stranger.address)).to.equal(false);
      // Once this key's network is saved, the agreement is used up, in storage too.
      savedNetwork(s);
      expect(maySaveOver(s, previous.address)).to.equal(false);
      expect(listSessions()[0].replaceDeployer).to.equal(undefined);
      expect(maySaveOver(s, s.address)).to.equal(true);
    });

    it("is kept a day, so money that arrives late is found and refunded", async () => {
      const { newSession, listSessions, REFUND_KEEP_SECONDS } = await import("../../nextjs/lib/v1deploy/session");
      const { settleSession } = await import("../../nextjs/lib/v1deploy/browser");
      const s = newSession({
        chainId: 31337,
        rpcUrl: "http://unused.invalid",
        name: "Hardhat",
        currencySymbol: "ETH",
        demoContent: false,
      });
      const c = clients(s.privateKey);
      // No block-number cache: this chain mines faster than viem's cache expires.
      const reader = createPublicClient({ chain, transport: custom(network.provider), cacheTime: 0 });
      const mine = (n: number) => network.provider.send("hardhat_mine", [`0x${n.toString(16)}`]);
      const stored = () => listSessions().find(x => x.address === s.address);
      // The page marks a refund at its block; this key had nothing on it.
      s.refundedAt = (await reader.getBlockNumber()).toString();
      s.allowedLeft = "0";
      const { saveSession } = await import("../../nextjs/lib/v1deploy/session");
      saveSession(s);

      // Deep enough, but within the day: kept (the page then looks every few minutes).
      await mine(5);
      expect(await settleSession(stored()!, reader as any)).to.equal("kept");
      expect(stored()).to.not.equal(undefined);

      // A second transfer lands: the key is unmarked and can be refunded.
      await fund(s.address, "1");
      expect(await settleSession(stored()!, reader as any)).to.equal("funded");
      expect(stored()!.refundedAt).to.equal(undefined);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: s.address, startNonce: 0 });
      const { ctx } = await context(bundle, plan, c);
      const [funder] = await ethers.getSigners();
      const back = await refundAll(ctx, funder.address as `0x${string}`);
      expect(back.left).to.equal(0n);
      expect(back.sent > 0n).to.equal(true);

      // Marked again at the second refund: still kept until a day of chain time has passed.
      const again = stored()!;
      again.refundedAt = back.block!.toString();
      saveSession(again);
      expect(await settleSession(stored()!, reader as any)).to.equal("settling");
      await mine(5);
      expect(await settleSession(stored()!, reader as any)).to.equal("kept");
      await network.provider.send("evm_increaseTime", [Number(REFUND_KEEP_SECONDS) - 120]);
      await mine(1);
      expect(await settleSession(stored()!, reader as any)).to.equal("kept");
      await network.provider.send("evm_increaseTime", [240]);
      await mine(1);
      expect(await settleSession(stored()!, reader as any)).to.equal("deleted");
      expect(stored()).to.equal(undefined);
    });
  });

  describe("copies the browser keeps", () => {
    it("the demo files are the approved copies", () => {
      // Approved by the Content Lead on 2026-12-27; a change needs their yes again.
      expect(DEMO_FILES.map(f => [`/${f.folder}/${f.name}`, f.contentType, f.sha256])).to.deep.equal([
        [
          "/poems/hope-is-the-thing-with-feathers.txt",
          "text/plain; charset=utf-8",
          "0x4a1d9b5af30b4843d58b50a5e6818ae6f0fcaf3dc7182c629546a6a2da47af56",
        ],
        ["/images/efs-logo.png", "image/png", "0xf50a3e1f804664b994f788b9a8e15f40e338a1c84d5eaa513d2c6e9a627de168"],
      ]);
      expect(sha256(new TextEncoder().encode(DEMO_FILES[0].text!))).to.equal(DEMO_FILES[0].sha256);
      const png = fs.readFileSync(path.join(__dirname, "../../nextjs/public/efs-logo.png"));
      expect(sha256(new Uint8Array(png))).to.equal(DEMO_FILES[1].sha256);
    });

    it("the committed code bundle is current", async () => {
      const fresh = serializeBundle(await buildV1DeployBundle());
      const committed = fs.readFileSync(V1_DEPLOY_BUNDLE_PATH, "utf8");
      expect(committed === fresh, "run `yarn workspace @se-2/hardhat bundle:v1-deploy` and commit the result").to.equal(
        true,
      );
    });

    it("the schema set and bootstrap tree match deploy-lib", () => {
      expect(web.SCHEMAS.map(s => ({ ...s }))).to.deep.equal(LIB_SCHEMAS.map(s => ({ ...s })));
      expect([...web.RESOLVERS]).to.deep.equal(LIB_RESOLVERS);
      expect(web.BOOTSTRAP_SCAFFOLDING.map(s => ({ ...s }))).to.deep.equal(LIB_BOOTSTRAP);
    });

    it("every ABI fragment exists in the contract it calls", async () => {
      const targets: [keyof typeof abis, string[]][] = [
        [
          "schemaRegistryAbi",
          ["@ethereum-attestation-service/eas-contracts/contracts/SchemaRegistry.sol:SchemaRegistry"],
        ],
        ["easAbi", ["@ethereum-attestation-service/eas-contracts/contracts/EAS.sol:EAS"]],
        ["indexerAbi", ["EFSIndexer"]],
        ["edgeResolverAbi", ["EdgeResolver"]],
        ["mirrorResolverAbi", ["MirrorResolver"]],
        ["listResolverAbi", ["ListResolver"]],
        ["listEntryResolverAbi", ["ListEntryResolver"]],
        ["aliasResolverAbi", ["AliasResolver"]],
        ["whiteoutResolverAbi", ["WhiteoutResolver"]],
        ["systemAccountAbi", ["SystemAccount"]],
        [
          "ownableAbi",
          [
            "EFSIndexer",
            "MirrorResolver",
            "SystemAccount",
            "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol:ProxyAdmin",
          ],
        ],
      ];
      for (const [key, names] of targets) {
        for (const name of names) {
          const art = await artifacts.readArtifact(name);
          const have = new Set(
            (art.abi as AbiFunction[]).filter(i => i.type === "function").map(i => toFunctionSelector(i)),
          );
          for (const item of abis[key] as readonly AbiFunction[]) {
            expect(have.has(toFunctionSelector(item)), `${key}.${item.name} missing from ${name}`).to.equal(true);
          }
        }
      }
    });
  });

  describe("a full run", () => {
    it("deploys its own EAS, renounces every owner, verifies as immutable and refunds", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const { ctx, gas, txs } = await context(bundle, plan, c);
      await runSteps(ctx, buildSteps(plan, { ownership: "renounce" }));

      const record = recordFromPlan(plan, { ownership: "renounce", demoContent: false, txs });
      const result = await verifyDeployment(c.publicClient as any, bundle, record);
      expect(result.problems).to.deep.equal([]);
      expect(result.provenanceProblems).to.deep.equal([]);
      expect(result.easVerified).to.equal(true);
      expect(result.proven).to.equal(true);
      expect(result.defaultLenses).to.deep.equal([plan.deployer]);
      expect(result.immutable).to.equal(true);
      const offline = await verifyDeployment(
        {
          ...c.publicClient,
          readContract: (request: any) => {
            if (request.functionName === "owner") throw new Error("read failed");
            return c.publicClient.readContract(request);
          },
        } as any,
        bundle,
        record,
      );
      expect(offline.codeOk).to.equal(false);
      expect(offline.immutable).to.equal(false);
      expect(offline.ownersComplete).to.equal(false);
      expect(gas.used < V1_DEPLOY_GAS_BUDGET, `used ${gas.used} gas, budget ${V1_DEPLOY_GAS_BUDGET}`).to.equal(true);

      const [funder] = await ethers.getSigners();
      const before = await ethers.provider.getBalance(funder.address);
      const { sent, left } = await refundAll(ctx, funder.address as `0x${string}`);
      expect(left).to.equal(0n);
      expect(sent > 0n).to.equal(true);
      expect(await ethers.provider.getBalance(c.account.address)).to.equal(0n);
      expect((await ethers.provider.getBalance(funder.address)) - before).to.equal(sent);
      // The refund is part of the key's history; the record must list it to stay proven.
      const after = await verifyDeployment(c.publicClient as any, bundle, { ...record, txs });
      expect(after.immutable).to.equal(true);
      const missingRefund = await verifyDeployment(c.publicClient as any, bundle, { ...record, txs: txs.slice(0, -1) });
      expect(missingRefund.proven).to.equal(false);
    });

    it("writes the demo content as the deploy key, still proven and immutable", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      // The page fetches the logo from its own site; here it comes from the same file on disk.
      const publicDir = path.join(__dirname, "../../nextjs/public");
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string) =>
        new Response(new Uint8Array(fs.readFileSync(path.join(publicDir, String(url))))) as any) as typeof fetch;
      const { ctx, gas, txs } = await context(bundle, plan, c);
      const steps = buildSteps(plan, { ownership: "renounce", contentSteps: demoContentSteps(plan) });
      try {
        await runSteps(ctx, steps);
      } finally {
        globalThis.fetch = realFetch;
      }

      const result = await verifyDeployment(
        c.publicClient as any,
        bundle,
        recordFromPlan(plan, { ownership: "renounce", demoContent: true, txs }),
      );
      expect(result.provenanceProblems).to.deep.equal([]);
      expect(result.immutable).to.equal(true);
      expect(gas.used < V1_DEPLOY_GAS_BUDGET + V1_DEMO_CONTENT_GAS_BUDGET, `used ${gas.used}`).to.equal(true);

      // The router serves both files, byte for byte, through the deploy key's lens.
      const router = await ethers.getContractAt("EFSRouter", plan.views.EFSRouter);
      const served = async (folder: string, name: string) => {
        const [status, body, headers] = await router.request(
          [folder, name],
          [{ key: "lenses", value: c.account.address }],
        );
        expect(status).to.equal(200n);
        return { body: ethers.getBytes(body), headers: headers.map((h: any) => `${h.key}: ${h.value}`) };
      };
      const poem = await served("poems", "hope-is-the-thing-with-feathers.txt");
      // Inline (`data:`) files come back as an external-body redirect carrying the data URI.
      const redirect = poem.headers.find(h => h.includes("message/external-body"))!;
      const b64 = /;base64,([A-Za-z0-9+/=]+)"/.exec(redirect)![1];
      expect(Buffer.from(b64, "base64").toString("utf8")).to.equal(DEMO_FILES[0].text);
      const logo = await served("images", "efs-logo.png");
      expect(Buffer.from(logo.body).equals(fs.readFileSync(path.join(publicDir, "efs-logo.png")))).to.equal(true);
      expect(logo.headers).to.include("Content-Type: image/png");

      // The logo needed a storage chunk and its manager. The manager's runtime can't change its list.
      const made: `0x${string}`[] = [];
      let totalGas = 0n;
      for (const h of txs) {
        const r = await c.publicClient.getTransactionReceipt({ hash: h });
        expect(r.status).to.equal("success");
        totalGas += r.gasUsed;
        if (r.contractAddress && !plan.creations.some(x => x.address === getAddress(r.contractAddress!))) {
          made.push(getAddress(r.contractAddress));
        }
      }
      expect(gas.used).to.equal(totalGas);
      expect(made.length).to.equal(2);
      const managerCode = ethers.getBytes((await c.publicClient.getCode({ address: made[1] }))!);
      const metadata =
        managerCode.length - 2 - ((managerCode[managerCode.length - 2] << 8) | managerCode[managerCode.length - 1]);
      const forbidden = new Set([0x55, 0xf0, 0xf1, 0xf2, 0xf4, 0xf5, 0xff]); // SSTORE, CREATE, calls, CREATE2, SELFDESTRUCT
      for (let pc = 0; pc < metadata; pc++) {
        const op = managerCode[pc];
        expect(forbidden.has(op), `opcode 0x${op.toString(16)} at ${pc}`).to.equal(false);
        if (op >= 0x60 && op <= 0x7f) pc += op - 0x5f;
      }

      // Control: a storage chunk with any other bytes is not a demo file, and the proof fails.
      const other = await c.walletClient.sendTransaction({
        account: c.account,
        chain: c.walletClient.chain,
        data: "0x6100038060" + "0a3d393df300" + "beef",
      } as any);
      await c.publicClient.waitForTransactionReceipt({ hash: other });
      const tampered = await verifyDeployment(
        c.publicClient as any,
        bundle,
        recordFromPlan(plan, { ownership: "renounce", demoContent: true, txs: [...txs, other] }),
      );
      expect(tampered.proven).to.equal(false);
      expect(tampered.provenanceProblems.join(" ")).to.contain("neither planned nor a demo file");

      // A second run writes nothing: every demo step is done by what the chain says.
      let ran = 0;
      await runSteps(ctx, steps, p => {
        if (p.state === "running" && p.stepId.startsWith("demo:")) ran++;
      });
      expect(ran).to.equal(0);
    });

    it("keeps back twice the quoted data fee on an OP-Stack chain, and reports what may stay", async () => {
      const c = clients();
      await fund(c.account.address, "1");
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const { ctx } = await context(bundle, plan, c);
      const mock = await artifacts.readArtifact("MockOpGasPriceOracle");
      await network.provider.send("hardhat_setCode", [OP_GAS_PRICE_ORACLE, mock.deployedBytecode]);
      try {
        const [funder] = await ethers.getSigners();
        const { sent, left, allowedLeft } = await refundAll(ctx, funder.address as `0x${string}`);
        // The mock quotes 1e12 wei and this chain never charges it, so exactly the reserve stays.
        expect(allowedLeft).to.equal(2n * 10n ** 12n);
        expect(left).to.equal(allowedLeft);
        expect(sent > 0n).to.equal(true);
      } finally {
        await network.provider.send("hardhat_setCode", [OP_GAS_PRICE_ORACLE, "0x"]);
      }
    });

    it("with less than a transfer's fee, answers nothing to send before any estimate", async () => {
      const c = clients();
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const { ctx } = await context(bundle, plan, c);
      const asked: string[] = [];
      ctx.publicClient = {
        ...c.publicClient,
        estimateGas: async (a: any) => (asked.push("estimateGas"), c.publicClient.estimateGas(a)),
        getCode: async (a: any) => (asked.push("getCode"), c.publicClient.getCode(a)),
      } as any;
      const [funder] = await ethers.getSigners();
      await (await funder.sendTransaction({ to: c.account.address, value: 1000n })).wait();
      const mock = await artifacts.readArtifact("MockOpGasPriceOracle");
      await network.provider.send("hardhat_setCode", [OP_GAS_PRICE_ORACLE, mock.deployedBytecode]);
      try {
        const dust = await refundAll(ctx, funder.address as `0x${string}`);
        expect(dust).to.deep.equal({ sent: 0n, left: 1000n, allowedLeft: 0n });
        expect(asked).to.deep.equal([]);
        // The control: with enough on the key the same client is asked, and the refund goes out.
        await fund(c.account.address, "1");
        const back = await refundAll(ctx, funder.address as `0x${string}`);
        expect(back.sent > 0n).to.equal(true);
        expect(asked).to.include("estimateGas");
      } finally {
        await network.provider.send("hardhat_setCode", [OP_GAS_PRICE_ORACLE, "0x"]);
      }
    });

    it("proves the deployer lens before the refund and again with the refund listed", async () => {
      const d = await fullDeploy(bundle);
      const before = await verifyDeployment(d.c.publicClient as any, bundle, d.record);
      expect(before.defaultLenses).to.deep.equal([d.plan.deployer]);
      const [funder] = await ethers.getSigners();
      await refundAll(d.ctx, funder.address as `0x${string}`);
      const after = await verifyDeployment(d.c.publicClient as any, bundle, { ...d.record, txs: [...d.txs] });
      expect(after.defaultLenses).to.deep.equal([d.plan.deployer]);
      // The record saved before the refund no longer holds once the refund is sent.
      const stale = await verifyDeployment(d.c.publicClient as any, bundle, { ...d.record, txs: d.txs.slice(0, -1) });
      expect(stale.defaultLenses).to.deep.equal([]);
    });

    it("keep mode leaves all 11 owner roles with the key and is not immutable", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const { ctx } = await context(bundle, plan, c);
      await runSteps(ctx, buildSteps(plan, { ownership: "keep" }));
      const result = await verifyDeployment(
        c.publicClient as any,
        bundle,
        recordFromPlan(plan, { ownership: "keep", demoContent: false }),
      );
      expect(result.codeOk).to.equal(true);
      expect(result.immutable).to.equal(false);
      expect(result.owners).to.have.length(11);
      expect(result.owners.map(o => o.address).sort()).to.deep.equal(
        ownerRoles(plan)
          .map(o => o.address)
          .sort(),
      );
    });

    it("resumes after a stop by what the chain says, and finishes", async () => {
      const key = generatePrivateKey();
      const c = clients(key);
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const steps = buildSteps(plan, { ownership: "renounce" });
      const txs: `0x${string}`[] = [];
      const first = await context(bundle, plan, c, txs);
      let ran = 0;
      first.ctx.isCancelled = () => ran >= 25;
      await runSteps(first.ctx, steps, p => {
        if (p.state === "done") ran++;
      }).then(
        () => expect.fail("should have stopped"),
        e => expect((e as Error).message).to.equal(CANCELLED),
      );

      // A new tab: new clients, rebuilt plan, no stored progress.
      const again = clients(key);
      const plan2 = buildDeployPlan({ bundle, chainId: 31337, deployer: again.account.address, startNonce: 0 });
      expect(plan2.proxies).to.deep.equal(plan.proxies);
      const second = await context(bundle, plan2, again, txs);
      let skipped = 0;
      await runSteps(second.ctx, buildSteps(plan2, { ownership: "renounce" }), p => {
        if (p.state === "skipped") skipped++;
      });
      expect(skipped >= 25).to.equal(true);
      const result = await verifyDeployment(
        again.publicClient as any,
        bundle,
        recordFromPlan(plan2, { ownership: "renounce", demoContent: false, txs }),
      );
      expect(result.provenanceProblems).to.deep.equal([]);
      expect(result.immutable).to.equal(true);
    });

    it("reuses an EAS already on the chain", async () => {
      const a = clients();
      await fund(a.account.address);
      const planA = buildDeployPlan({ bundle, chainId: 31337, deployer: a.account.address, startNonce: 0 });
      // Only the EAS + registry creations.
      const easOnly = buildSteps(planA, { ownership: "keep" }).filter(s =>
        ["create:SchemaRegistry", "create:EAS"].includes(s.id),
      );
      await runSteps((await context(bundle, planA, a)).ctx, easOnly);

      const b = clients();
      await fund(b.account.address);
      const planB = buildDeployPlan({
        bundle,
        chainId: 31337,
        deployer: b.account.address,
        startNonce: 0,
        existingEas: { eas: planA.eas, schemaRegistry: planA.schemaRegistry },
      });
      expect(planB.deploysEas).to.equal(false);
      const runB = await context(bundle, planB, b);
      await runSteps(runB.ctx, buildSteps(planB, { ownership: "renounce" }));
      const result = await verifyDeployment(
        b.publicClient as any,
        bundle,
        recordFromPlan(planB, { ownership: "renounce", demoContent: false, txs: runB.txs }),
      );
      // Its own creations are proven; the reused EAS's history is not, so no immutable badge.
      expect(result.provenanceProblems).to.deep.equal([
        "EAS and its schema registry were already on the chain, so their history can't be proven here.",
      ]);
      expect(result.proven).to.equal(false);
      expect(result.defaultLenses).to.deep.equal([]);
      expect(result.problems).to.deep.equal([]);
      expect(result.easVerified).to.equal(true);
      expect(result.owners).to.deep.equal([]);
      expect(result.immutable).to.equal(false);
    });

    it("stops, unrecoverably, when the key's nonce was used by something else", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      await c.walletClient.sendTransaction({ to: c.account.address, value: 0n });
      const { ctx } = await context(bundle, plan, c);
      const err = await runSteps(ctx, buildSteps(plan, { ownership: "renounce" })).then(
        () => undefined,
        e => e,
      );
      expect(err).to.be.instanceOf(DeployStopped);
      expect((err as DeployStopped).unrecoverable).to.equal(true);
      expect((err as DeployStopped).stepId).to.equal("create:SchemaRegistry");
    });

    it("stops before sealing when someone else wrote the root folder first", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const { ctx } = await context(bundle, plan, c);
      const steps = buildSteps(plan, { ownership: "renounce" });
      const upTo = steps.findIndex(s => s.id === "bootstrap");
      await runSteps(ctx, steps.slice(0, upTo));

      // The one-block window between registering ANCHOR and bootstrap: a stranger attests a root.
      const [, stranger] = await ethers.getSigners();
      const eas = await ethers.getContractAt(
        "@ethereum-attestation-service/eas-contracts/contracts/IEAS.sol:IEAS",
        plan.eas,
        stranger,
      );
      await (
        await eas.attest({
          schema: plan.schemaUIDs.ANCHOR,
          data: {
            recipient: ethers.ZeroAddress,
            expirationTime: 0,
            revocable: false,
            refUID: ethers.ZeroHash,
            data: ethers.AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], ["root", ethers.ZeroHash]),
            value: 0,
          },
        })
      ).wait();

      const err = await runSteps(ctx, steps).then(
        () => undefined,
        e => e,
      );
      expect(err).to.be.instanceOf(DeployStopped);
      expect((err as DeployStopped).stepId).to.equal("bootstrap");
      expect((err as DeployStopped).unrecoverable).to.equal(true);
      const sa = await ethers.getContractAt("SystemAccount", plan.proxies.SystemAccount);
      expect(await sa.bootstrapSealed()).to.equal(false);

      const result = await verifyDeployment(
        c.publicClient as any,
        bundle,
        recordFromPlan(plan, { ownership: "renounce", demoContent: false }),
      );
      expect(result.codeOk).to.equal(false);
      expect(result.problems.join(" ")).to.match(/not written by the system account|missing/);
    });

    it("a record without its tx list is EFS v1 but never badged immutable", async () => {
      const d = await fullDeploy(bundle);
      const { txs: _txs, ...bare } = d.record;
      const result = await verifyDeployment(d.c.publicClient as any, bundle, bare);
      expect(result.codeOk).to.equal(true);
      expect(result.proven).to.equal(false);
      expect(result.immutable).to.equal(false);
    });

    it("an unlisted transaction from the key breaks the proof", async () => {
      const d = await fullDeploy(bundle);
      await d.c.walletClient.sendTransaction({ to: d.c.account.address, value: 0n, data: "0x1234" });
      const result = await verifyDeployment(d.c.publicClient as any, bundle, d.record);
      expect(result.proven).to.equal(false);
      expect(result.provenanceProblems.join(" ")).to.match(/sent \d+ transactions, but the record lists/);
    });

    it("a listed call the deploy doesn't make breaks the proof", async () => {
      const d = await fullDeploy(bundle);
      // A harmless view call sent as a transaction: it mines, but it isn't one of the deploy's calls.
      const indexer = await ethers.getContractAt("EFSIndexer", d.plan.proxies.EFSIndexer);
      const data = indexer.interface.encodeFunctionData("ANCHOR_SCHEMA_UID") as `0x${string}`;
      const hash = await d.c.walletClient.sendTransaction({ to: d.plan.proxies.EFSIndexer, value: 0n, data });
      const result = await verifyDeployment(d.c.publicClient as any, bundle, { ...d.record, txs: [...d.txs, hash] });
      expect(result.proven).to.equal(false);
      expect(result.provenanceProblems.join(" ")).to.match(/a call the deploy doesn't make/);
    });

    it("an EAS attestation breaks the proof of a record without demo content", async () => {
      const d = await fullDeploy(bundle);
      // A plain schema someone else registered; the key attests to it.
      const [funder] = await ethers.getSigners();
      const registry = await ethers.getContractAt("SchemaRegistry", d.plan.schemaRegistry, funder);
      await (await registry.register("bool note", ethers.ZeroAddress, true)).wait();
      const schema = ethers.solidityPackedKeccak256(
        ["string", "address", "bool"],
        ["bool note", ethers.ZeroAddress, true],
      );
      const eas = await ethers.getContractAt("EAS", d.plan.eas);
      const data = eas.interface.encodeFunctionData("attest", [
        {
          schema,
          data: {
            recipient: ethers.ZeroAddress,
            expirationTime: 0n,
            revocable: true,
            refUID: `0x${"00".repeat(32)}`,
            data: "0x",
            value: 0n,
          },
        },
      ]) as `0x${string}`;
      const hash = await d.c.walletClient.sendTransaction({ to: d.plan.eas, value: 0n, data });
      const txs = [...d.txs, hash];
      const plain = await verifyDeployment(d.c.publicClient as any, bundle, { ...d.record, txs });
      expect(plain.proven).to.equal(false);
      expect(plain.provenanceProblems.join(" ")).to.match(/a call the deploy doesn't make/);
      // The control: the same history, recorded as having demo content, is proven.
      const demo = await verifyDeployment(d.c.publicClient as any, bundle, { ...d.record, demoContent: true, txs });
      expect(demo.proven).to.equal(true);
    });

    it("a listed transaction that isn't mined breaks the proof", async () => {
      const d = await fullDeploy(bundle);
      const last = d.txs[d.txs.length - 1];
      const pendingLast = {
        ...d.c.publicClient,
        getTransaction: async (a: any) => {
          const tx = await d.c.publicClient.getTransaction(a);
          return a.hash === last ? { ...tx, blockNumber: null, blockHash: null } : tx;
        },
      };
      const result = await verifyDeployment(pendingLast as any, bundle, d.record);
      expect(result.proven).to.equal(false);
      expect(result.provenanceProblems.join(" ")).to.match(/isn't mined/);
      expect((await verifyDeployment(d.c.publicClient as any, bundle, d.record)).proven).to.equal(true);
    });

    it("an owner-set sorts anchor fails the code check", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      const run = await context(bundle, plan, c);
      await runSteps(run.ctx, buildSteps(plan, { ownership: "keep" }));
      const indexer = await ethers.getContractAt("EFSIndexer", plan.proxies.EFSIndexer);
      const data = indexer.interface.encodeFunctionData("setSortsAnchor", [ethers.id("sorts")]);
      const hash = await c.walletClient.sendTransaction({ to: plan.proxies.EFSIndexer, data: data as `0x${string}` });
      await c.publicClient.waitForTransactionReceipt({ hash });
      const result = await verifyDeployment(
        c.publicClient as any,
        bundle,
        recordFromPlan(plan, { ownership: "keep", demoContent: false, txs: [...run.txs, hash] }),
      );
      expect(result.codeOk).to.equal(false);
      expect(result.problems.join(" ")).to.match(/sortsAnchorUID/);
    });

    it("a proxy whose code names another admin fails the code check", async () => {
      const d = await fullDeploy(bundle);
      const proxy = d.plan.proxies.SystemAccount;
      const code = await ethers.provider.getCode(proxy);
      const [, stranger] = await ethers.getSigners();
      const { start, length } = bundle.contracts.TransparentUpgradeableProxy.immutables[0];
      const word = stranger.address
        .slice(2)
        .toLowerCase()
        .padStart(length * 2, "0");
      const patched = "0x" + code.slice(2, 2 + 2 * start) + word + code.slice(2 + 2 * (start + length));
      await network.provider.send("hardhat_setCode", [proxy, patched]);
      const result = await verifyDeployment(d.c.publicClient as any, bundle, d.record);
      expect(result.codeOk).to.equal(false);
      expect(result.problems.join(" ")).to.match(/SystemAccount's proxy code names another admin/);
    });

    it("only a record whose deployer created its addresses earns the deployer lens", async () => {
      const d = await fullDeploy(bundle);
      expect(() => planForRecord(bundle, d.record)).not.to.throw();
      const [, stranger] = await ethers.getSigners();
      const claimed = { ...d.record, deployer: stranger.address as `0x${string}` };
      expect(() => planForRecord(bundle, claimed)).to.throw(/not where a deploy from/);
      const result = await verifyDeployment(d.c.publicClient as any, bundle, claimed);
      expect(result.proven).to.equal(false);
    });

    it("the deployer lens lapses once the key sends or signs anything more", async () => {
      const d = await fullDeploy(bundle);
      expect(await deployerLensHolds(d.c.publicClient as any, d.record)).to.equal(true);
      expect(await deployerLensHolds(d.c.publicClient as any, { ...d.record, txs: undefined })).to.equal(false);
      // A transaction beyond the record (the key was kept).
      const [funder] = await ethers.getSigners();
      await d.c.walletClient.sendTransaction({
        account: d.c.account,
        chain: d.c.walletClient.chain,
        to: funder.address as `0x${string}`,
        value: 1n,
      });
      expect(await deployerLensHolds(d.c.publicClient as any, d.record)).to.equal(false);
      // A delegated EAS signature relayed by someone else moves EAS's nonce instead.
      const fresh = await fullDeploy(bundle);
      const eas = await ethers.getContractAt(
        ["function increaseNonce(uint256)", "function getNonce(address) view returns (uint256)"],
        fresh.record.eas,
      );
      await fund(fresh.c.account.address, "1");
      await fresh.c.walletClient.writeContract({
        account: fresh.c.account,
        chain: fresh.c.walletClient.chain,
        address: fresh.record.eas,
        abi: [
          {
            type: "function",
            name: "increaseNonce",
            stateMutability: "nonpayable",
            inputs: [{ name: "n", type: "uint256" }],
            outputs: [],
          },
        ],
        functionName: "increaseNonce",
        args: [1n],
      });
      expect(await eas.getNonce(fresh.c.account.address)).to.equal(1n);
      // Its key also moved (the call above), so check the EAS half alone with a record that counts it.
      const txsPlusOne = [...fresh.record.txs!, fresh.record.txs![0]];
      expect(await deployerLensHolds(fresh.c.publicClient as any, { ...fresh.record, txs: txsPlusOne })).to.equal(
        false,
      );
    });

    it("verify refuses a record that names the wrong code", async () => {
      const c = clients();
      await fund(c.account.address);
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: c.account.address, startNonce: 0 });
      await runSteps((await context(bundle, plan, c)).ctx, buildSteps(plan, { ownership: "renounce" }));
      const record = recordFromPlan(plan, { ownership: "renounce", demoContent: false });
      // Swap two views: both are real v1 code, but in the wrong slot.
      const swapped = {
        ...record,
        contracts: {
          ...record.contracts,
          EFSRouter: record.contracts.EFSFileView,
          EFSFileView: record.contracts.EFSRouter,
        },
      };
      const result = await verifyDeployment(c.publicClient as any, bundle, swapped);
      expect(result.codeOk).to.equal(false);
      expect(result.immutable).to.equal(false);
    });
  });

  describe("price check (live estimate scales the budgets)", function () {
    /** A JSON-RPC server over real HTTP; `answer` returns a result or throws a JSON-RPC error. */
    async function rpcServer(answer: (method: string) => unknown, status = 200) {
      const methods: string[] = [];
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", c => (body += c));
        req.on("end", () => {
          const { id, method } = JSON.parse(body);
          methods.push(method);
          res.writeHead(status, { "content-type": "application/json" });
          if (status !== 200) return res.end("{}");
          try {
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result: answer(method) }));
          } catch (e) {
            res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: (e as Error).message } }));
          }
        });
      });
      await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const client = createPublicClient({ transport: http(url, { retryCount: 0 }) });
      return { client, methods, close: () => new Promise(r => server.close(r)) };
    }
    const hex = (n: bigint) => `0x${n.toString(16)}`;

    it("pins V1_ROUTER_CREATION_GAS to Hardhat's estimate of the planned router creation", async function () {
      const plan = buildDeployPlan({ bundle, chainId: 31337, deployer: PRICE_CHECK_DEPLOYER, startNonce: 0 });
      const router = plan.creations.find(c => c.id === "create:EFSRouter")!;
      const gas = await clients().publicClient.estimateGas({ account: PRICE_CHECK_DEPLOYER, data: router.data });
      const off = gas > V1_ROUTER_CREATION_GAS ? gas - V1_ROUTER_CREATION_GAS : V1_ROUTER_CREATION_GAS - gas;
      expect(off * 100n <= V1_ROUTER_CREATION_GAS, `Hardhat estimates ${gas}`).to.equal(true);
    });

    it("scales every budget and the quote by a high live estimate", async function () {
      const live = V1_ROUTER_CREATION_GAS * 7n;
      const rpc = await rpcServer(m => (m === "eth_estimateGas" ? hex(live) : null));
      try {
        const price = await checkDeployPrice(rpc.client, bundle, { chainId: 31337, blockGasLimit: 200_000_000n });
        expect(price.ok).to.equal(true);
        if (!price.ok) return;
        expect(price.routerGas).to.equal(live);
        expect(price.budgets).to.deep.equal({
          deploy: V1_DEPLOY_GAS_BUDGET * 7n,
          demo: V1_DEMO_CONTENT_GAS_BUDGET * 7n,
          maxTx: V1_DEPLOY_MAX_TX_GAS * 7n,
        });
        expect(fundingQuote(3n, true, price.budgets)).to.equal(fundingQuote(3n, true) * 7n);
        expect(fundingMinimum(10n, false, price.budgets)).to.equal(fundingMinimum(10n, false) * 7n);
        // It only estimates; nothing is signed or sent.
        expect(rpc.methods).to.deep.equal(["eth_estimateGas"]);
      } finally {
        await rpc.close();
      }
    });

    it("counts a ratio below 1 as 1", async function () {
      expect(scaledBudgets(V1_ROUTER_CREATION_GAS / 2n)).to.deep.equal(scaledBudgets());
      expect(scaledBudgets(V1_ROUTER_CREATION_GAS + 1n).deploy > V1_DEPLOY_GAS_BUDGET).to.equal(true);
    });

    it("refuses, asking for nothing, when the RPC won't estimate", async function () {
      const rpc = await rpcServer(() => {
        throw new Error("execution reverted");
      });
      try {
        const price = await checkDeployPrice(rpc.client, bundle, { chainId: 31337, blockGasLimit: 200_000_000n });
        expect(price.ok).to.equal(false);
        if (price.ok) return;
        expect(price.message).to.match(/couldn't estimate the deploy's gas/);
        expect(price.message).to.match(/Nothing was sent/);
        expect(rpc.methods).to.deep.equal(["eth_estimateGas"]);
      } finally {
        await rpc.close();
      }
    });

    it("refuses when the RPC fails over HTTP or answers a zero estimate", async function () {
      const down = await rpcServer(() => null, 503);
      const zero = await rpcServer(() => "0x0");
      try {
        for (const rpc of [down, zero]) {
          const price = await checkDeployPrice(rpc.client, bundle, { chainId: 31337, blockGasLimit: 200_000_000n });
          expect(price.ok).to.equal(false);
          if (!price.ok) expect(price.message).to.match(/couldn't estimate the deploy's gas/);
        }
      } finally {
        await down.close();
        await zero.close();
      }
    });

    it("refuses when the scaled deploy doesn't fit the chain's blocks", async function () {
      const live = 31_326_734n;
      const rpc = await rpcServer(() => hex(live));
      try {
        // The router fits, the scaled bootstrap doesn't.
        const scaledMax = scaledBudgets(live).maxTx;
        const price = await checkDeployPrice(rpc.client, bundle, { chainId: 31337, blockGasLimit: scaledMax - 1n });
        expect(price.ok).to.equal(false);
        if (!price.ok) expect(price.message).to.match(/blocks hold .* gas; the largest deploy step needs about/);
        const fits = await checkDeployPrice(rpc.client, bundle, { chainId: 31337, blockGasLimit: scaledMax });
        expect(fits.ok).to.equal(true);
        const tooSmall = await checkDeployPrice(rpc.client, bundle, { chainId: 31337, blockGasLimit: live - 1n });
        expect(tooSmall.ok).to.equal(false);
      } finally {
        await rpc.close();
      }
    });
    it("re-prices a stale tab's Deploy under the key lock, so it writes nothing", async function () {
      const g = globalThis as { window?: unknown };
      const before = g.window;
      const store = new Map<string, string>();
      g.window = {
        localStorage: {
          get length() {
            return store.size;
          },
          key: (i: number) => [...store.keys()][i] ?? null,
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
      };
      try {
        const { newSession, listSessions, saveSession } = await import("../../nextjs/lib/v1deploy/session");
        const { deploySession } = await import("../../nextjs/lib/v1deploy/browser");
        const s = newSession({
          chainId: 31337,
          rpcUrl: "http://unused.invalid",
          name: "Hardhat",
          currencySymbol: "ETH",
          demoContent: false,
        });
        const [staleTab] = listSessions();
        // The other tab sent a transaction and retired the key.
        s.txs.push("0x1234");
        s.retired = true;
        saveSession(s);
        const stored = new Map(store);
        // The chain now prices the router differently from what the stale tab last saw.
        const calls: string[] = [];
        const client = {
          getBlock: async () => (calls.push("getBlock"), { gasLimit: 200_000_000n }),
          estimateGas: async () => (calls.push("estimateGas"), V1_ROUTER_CREATION_GAS * 3n),
          getBalance: async () => (calls.push("getBalance"), 10n ** 20n),
          getGasPrice: async () => (calls.push("getGasPrice"), 1n),
        };
        const quiet = { log: () => undefined, isCancelled: () => false, onReceipt: () => undefined };
        const err = await deploySession(staleTab, bundle, client, { decimals: 18, symbol: "ETH" }, quiet).then(
          () => undefined,
          (e: Error) => e,
        );
        expect(err?.message).to.equal("This deploy changed in another tab. Reload before continuing.");
        expect([...store.entries()]).to.deep.equal([...stored.entries()]);
        expect(calls).to.deep.equal([]);
      } finally {
        g.window = before;
      }
    });
  });
});
