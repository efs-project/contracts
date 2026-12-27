// The Explorer's in-browser v1 deploy (ADR-0072), run here against the in-process Hardhat chain.
//
// The engine lives in packages/nextjs/lib/v1deploy and talks viem; these tests drive it over
// Hardhat's provider with a fresh throwaway key, exactly as the browser does over an RPC URL.
// They also pin the copies the browser keeps (schemas, bootstrap tree, ABI fragments, the code
// bundle) to the contracts, so the two can't drift.

import "./helpers/nextjsPaths";
import { expect } from "chai";
import * as fs from "fs";
import { artifacts, ethers, network } from "hardhat";
import {
  type AbiFunction,
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  parseEther,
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
import { V1_DEMO_CONTENT_GAS_BUDGET, V1_DEPLOY_GAS_BUDGET } from "../../nextjs/lib/v1deploy/budget";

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
    it("is kept a day, so money that arrives late is found and refunded", async () => {
      const store = new Map<string, string>();
      const g = globalThis as { window?: unknown };
      const before = g.window;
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

        // Deep enough, but within the day: kept.
        await mine(5);
        expect(await settleSession(stored()!, reader as any)).to.equal("settling");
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
        await mine(5);
        expect(await settleSession(stored()!, reader as any)).to.equal("settling");
        await network.provider.send("evm_increaseTime", [Number(REFUND_KEEP_SECONDS) - 120]);
        await mine(1);
        expect(await settleSession(stored()!, reader as any)).to.equal("settling");
        await network.provider.send("evm_increaseTime", [240]);
        await mine(1);
        expect(await settleSession(stored()!, reader as any)).to.equal("deleted");
        expect(stored()).to.equal(undefined);
      } finally {
        g.window = before;
      }
    });
  });

  describe("copies the browser keeps", () => {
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
      expect(result.immutable).to.equal(true);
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
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
      const files = [DEMO_FILES[0], { folder: "images", name: "square.svg", contentType: "image/svg+xml", text: svg }];
      const { ctx, gas, txs } = await context(bundle, plan, c);
      const steps = buildSteps(plan, { ownership: "renounce", contentSteps: demoContentSteps(plan, files) });
      await runSteps(ctx, steps);

      const result = await verifyDeployment(
        c.publicClient as any,
        bundle,
        recordFromPlan(plan, { ownership: "renounce", demoContent: true, txs }),
      );
      expect(result.provenanceProblems).to.deep.equal([]);
      expect(result.immutable).to.equal(true);
      expect(gas.used < V1_DEPLOY_GAS_BUDGET + V1_DEMO_CONTENT_GAS_BUDGET, `used ${gas.used}`).to.equal(true);

      // The router serves the poem through the deploy key's lens.
      const router = await ethers.getContractAt("EFSRouter", plan.views.EFSRouter);
      const [status] = await router.request(
        ["poems", "hope-is-the-thing-with-feathers.txt"],
        [{ key: "lenses", value: c.account.address }],
      );
      expect(status).to.equal(200n);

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
});
