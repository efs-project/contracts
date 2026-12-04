/**
 * Humanode readback — does the chain hardhat is connected to run this checkout's EFS, wired the way
 * the deploy leaves it? READ-ONLY: it sends no transaction. The counterpart of sepoliaReadback.ts for
 * a chain whose EAS, SchemaRegistry and CreateX are its own (deploy-lib/prerequisites.ts).
 *
 *   yarn readback:humanode-local            (= hardhat run scripts/humanodeReadback.ts --network humanodeLocal)
 *
 * Checks:
 *   1. Prerequisites: the three contracts are at their Safe-singleton-factory addresses, and EAS is
 *      bound to the registry.
 *   2. Each proxy in deployments/<network>: implementation runtime code vs this checkout (constructor
 *      immutables masked), ProxyAdmin owner, contract owner where it has one, `getEAS()`.
 *   3. Each stateless view: runtime code vs this checkout, plus its constructor bindings.
 *   4. Every schema in deploy-lib/schemas.ts: registered, with the proxy as its resolver.
 *   5. Wiring and scaffolding: the indexer's partners, the sealed bootstrap, every bootstrap anchor
 *      (root, /tags, /tags/system, /transports and its children), all authored by SystemAccount.
 *   6. Chain rules over the deployer's transactions: every walked block carries the fixed base fee,
 *      every deployer transaction paid exactly that, none has a gas limit above the 48,000,000 cap,
 *      none reverted. A short chain (a local rehearsal) is walked whole; on a longer one only the
 *      prerequisite blocks and the span of the deployments/<network> receipts. A span too long to
 *      walk is a problem, not a skip.
 *
 * The expected owner is EFS_SAFE_ADDRESS when set, else the deployer account.
 * With EFS_READBACK_OUT=<dir> it also writes deployment-record.json and gas-per-step.md there.
 * Exit: 0 when everything holds, 1 otherwise.
 */

import * as fs from "fs";
import * as path from "path";
import { artifacts, deployments, ethers, getNamedAccounts, network, run } from "hardhat";
import { Contract, Interface, ZeroHash, formatEther, getAddress, getBytes, keccak256 } from "ethers";
import { HUMANODE_BASE_FEE_GWEI, HUMANODE_TX_GAS_CAP, SAFE_SINGLETON_FACTORY } from "../deploy-lib/addresses";
import { chainAddresses } from "../deploy-lib/chain";
import { BOOTSTRAP_SCAFFOLDING } from "../deploy-lib/orchestrate";
import { prerequisitesPath, readPrerequisites } from "../deploy-lib/prerequisites";
import { ResolverName, SCHEMAS, computeSchemaUID } from "../deploy-lib/schemas";
import { positiveIntEnvOr } from "../env";

const EIP1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
/// Longest chain this script walks block by block. A real Humanode chain is far longer; its base
/// fee and gas limits are the chain's business, not this deploy's.
const MAX_WALK_BLOCKS = 5_000;

// deployments/<network> record name → compiled contract name.
const PROXIES: Record<string, string> = {
  Indexer: "EFSIndexer",
  EdgeResolver: "EdgeResolver",
  MirrorResolver: "MirrorResolver",
  ListResolver: "ListResolver",
  ListEntryResolver: "ListEntryResolver",
  AliasResolver: "AliasResolver",
  WhiteoutResolver: "WhiteoutResolver",
  SystemAccount: "SystemAccount",
};
const OWNABLE = ["EFSIndexer", "MirrorResolver", "SystemAccount"];
const VIEWS = ["EFSFileView", "EFSRouter", "ListReader"];

type Verdict = "MATCH" | "SAME-LOGIC" | "DIFFERS";
const problems: string[] = [];
const provider = ethers.provider;

/** Compiled runtime bytecode plus the byte ranges holding constructor immutables. */
async function compiled(contractName: string): Promise<{ code: Uint8Array; immutables: [number, number][] }> {
  const artifact = await artifacts.readArtifact(contractName);
  const fqn = `${artifact.sourceName}:${artifact.contractName}`;
  const buildInfo = await artifacts.getBuildInfo(fqn);
  if (!buildInfo) throw new Error(`no build info for ${fqn} — run hardhat compile`);
  const out = buildInfo.output.contracts[artifact.sourceName][artifact.contractName] as any;
  const refs: Record<string, { start: number; length: number }[]> = out.evm.deployedBytecode.immutableReferences ?? {};
  const immutables = Object.values(refs)
    .flat()
    .map(r => [r.start, r.length] as [number, number]);
  return { code: getBytes(artifact.deployedBytecode), immutables };
}

function masked(code: Uint8Array, immutables: [number, number][]): Uint8Array {
  const out = Uint8Array.from(code);
  for (const [start, length] of immutables) out.fill(0, start, start + length);
  return out;
}

/** Drop the trailing CBOR metadata (its length is the final two bytes). */
function withoutMetadata(code: Uint8Array): Uint8Array {
  if (code.length < 2) return code;
  const cborLen = (code[code.length - 2] << 8) | code[code.length - 1];
  return cborLen + 2 <= code.length ? code.slice(0, code.length - cborLen - 2) : code;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

async function compareCode(address: string, contractName: string): Promise<Verdict> {
  const live = getBytes(await provider.getCode(address));
  if (live.length === 0) return "DIFFERS";
  const { code, immutables } = await compiled(contractName);
  const a = masked(live, immutables);
  const b = masked(code, immutables);
  if (sameBytes(a, b)) return "MATCH";
  if (sameBytes(withoutMetadata(a), withoutMetadata(b))) return "SAME-LOGIC";
  return "DIFFERS";
}

async function readSlotAddress(at: string, slot: string): Promise<string> {
  return getAddress("0x" + (await provider.getStorage(at, slot)).slice(-40));
}

/** A view call; `undefined` when it reverts or the function is not there. */
async function tryCall<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

const view = (at: string, signature: string) => {
  const name = signature.slice(0, signature.indexOf("("));
  return (...args: unknown[]) =>
    tryCall(() => new Contract(at, [`function ${signature}`], provider)[name](...args) as Promise<any>);
};

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();

function line(cols: string[]) {
  console.log("  " + cols[0].padEnd(22) + cols[1].padEnd(12) + (cols[2] ?? ""));
}

function expect(ok: boolean, problem: string): boolean {
  if (!ok) problems.push(problem);
  return ok;
}

interface WalkedTx {
  index: number;
  block: number;
  hash: string;
  to: string | null;
  input: string;
  gasLimit: bigint;
  gasUsed: bigint;
  gasPrice: bigint;
  status: number;
  created: string | null;
  logAddresses: string[];
  step: string;
  phase: "prerequisites" | "core" | "views" | "other";
}

async function main() {
  const { chainId } = await provider.getNetwork();
  const latest = await provider.getBlockNumber();
  await run("compile", { quiet: true });
  const chain = await chainAddresses();
  const { deployer } = await getNamedAccounts();
  const expectedOwner = getAddress(process.env.EFS_SAFE_ADDRESS || deployer);
  const baseFee = BigInt(positiveIntEnvOr("HUMANODE_BASE_FEE_GWEI", HUMANODE_BASE_FEE_GWEI)) * 1_000_000_000n;

  console.log(`Humanode readback: network "${network.name}", chainId ${chainId}, block ${latest}, vs this checkout\n`);

  // 1. Prerequisites
  console.log(`Prerequisites (${chain.source})`);
  if (chain.source !== "prerequisites") {
    throw new Error(`chainId ${chainId} uses the canonical Sepolia addresses — use readback:sepolia for those`);
  }
  const prereqRecord = readPrerequisites(prerequisitesPath(path.join(__dirname, ".."), network.name))!;
  for (const [name, address] of [
    ["SchemaRegistry", chain.schemaRegistry],
    ["EAS", chain.eas],
    ["CreateX", chain.createx],
  ]) {
    line([name, "PRESENT", `${address} · codehash ${keccak256(await provider.getCode(address))}`]);
  }
  const easVersion = await view(chain.eas, "VERSION() view returns (string)")();
  line(["EAS binding", "OK", `getSchemaRegistry() = ${chain.schemaRegistry} · VERSION ${easVersion ?? "?"}`]);

  // 2. Proxies
  console.log("\nProxied contracts (implementation code · ProxyAdmin owner · EAS)");
  const proxies = {} as Record<ResolverName | "SystemAccount", string>;
  const proxyRecord: Record<string, Record<string, string>> = {};
  for (const [record, contractName] of Object.entries(PROXIES)) {
    const proxy = getAddress((await deployments.get(record)).address);
    proxies[contractName as ResolverName] = proxy;
    const impl = await readSlotAddress(proxy, EIP1967_IMPL_SLOT);
    const verdict = await compareCode(impl, contractName);
    const admin = await readSlotAddress(proxy, EIP1967_ADMIN_SLOT);
    const adminOwner: string | undefined = await view(admin, "owner() view returns (address)")();
    const eas: string | undefined = await view(proxy, "getEAS() view returns (address)")();
    const owner: string | undefined = OWNABLE.includes(contractName)
      ? await view(proxy, "owner() view returns (address)")()
      : undefined;
    line([
      contractName,
      verdict,
      `proxy ${proxy} · impl ${impl} · admin owner ${adminOwner ?? "unreadable"}` +
        (OWNABLE.includes(contractName) ? ` · owner ${owner ?? "unreadable"}` : ""),
    ]);
    expect(verdict !== "DIFFERS", `${contractName}: live implementation differs from this checkout`);
    expect(
      same(adminOwner, expectedOwner),
      `${contractName}: ProxyAdmin owner is ${adminOwner}, expected ${expectedOwner}`,
    );
    expect(same(eas, chain.eas), `${contractName}: getEAS() is ${eas}, expected this chain's EAS ${chain.eas}`);
    if (OWNABLE.includes(contractName)) {
      expect(same(owner, expectedOwner), `${contractName}: owner is ${owner}, expected ${expectedOwner}`);
    }
    proxyRecord[contractName] = {
      proxy,
      implementation: impl,
      proxyAdmin: admin,
      proxyAdminOwner: adminOwner ?? "unreadable",
      ...(owner ? { owner } : {}),
    };
  }

  // 3. Views
  console.log("\nStateless views (runtime code · constructor bindings)");
  const uidOf = (name: string) => {
    const s = SCHEMAS.find(x => x.name === name)!;
    return computeSchemaUID(s.fieldString, proxies[s.resolver], s.revocable);
  };
  const BINDINGS: Record<string, Record<string, string>> = {
    EFSFileView: {
      indexer: proxies.EFSIndexer,
      edgeResolver: proxies.EdgeResolver,
      eas: chain.eas,
      whiteoutResolver: proxies.WhiteoutResolver,
    },
    EFSRouter: {
      indexer: proxies.EFSIndexer,
      eas: chain.eas,
      edgeResolver: proxies.EdgeResolver,
      schemaRegistry: chain.schemaRegistry,
      dataSchemaUID: uidOf("DATA"),
      systemAccount: proxies.SystemAccount,
      whiteoutResolver: proxies.WhiteoutResolver,
    },
    ListReader: {
      eas: chain.eas,
      resolver: proxies.ListEntryResolver,
      LIST_SCHEMA_UID: uidOf("LIST"),
      LIST_ENTRY_SCHEMA_UID: uidOf("LIST_ENTRY"),
    },
  };
  const viewRecord: Record<string, Record<string, string>> = {};
  for (const name of VIEWS) {
    const address = getAddress((await deployments.get(name)).address);
    const verdict = await compareCode(address, name);
    const wrong: string[] = [];
    for (const [getter, expected] of Object.entries(BINDINGS[name])) {
      const type = expected.length === 66 ? "bytes32" : "address";
      const live: string | undefined = await view(address, `${getter}() view returns (${type})`)();
      if (!same(live, expected)) wrong.push(`${getter}=${live ?? "unreadable"} (expected ${expected})`);
    }
    const codehash = keccak256(await provider.getCode(address));
    line([name, verdict, `${address} · ${wrong.length} wrong / ${Object.keys(BINDINGS[name]).length} binding(s)`]);
    expect(verdict !== "DIFFERS", `${name}: live view differs from this checkout`);
    for (const w of wrong) problems.push(`${name}: wrong binding ${w}`);
    viewRecord[name] = { address, runtimeCodehash: codehash };
  }

  // 4. Schemas
  console.log("\nSchemas (SchemaRegistry)");
  const registry = new Contract(
    chain.schemaRegistry,
    ["function getSchema(bytes32) view returns ((bytes32 uid, address resolver, bool revocable, string schema))"],
    provider,
  );
  const schemaRecord: Record<string, string> = {};
  for (const s of SCHEMAS) {
    const uid = computeSchemaUID(s.fieldString, proxies[s.resolver], s.revocable);
    const rec = await registry.getSchema(uid);
    const ok = rec.uid === uid && same(rec.resolver, proxies[s.resolver]) && rec.schema === s.fieldString;
    line([s.name, ok ? "REGISTERED" : "MISSING", uid]);
    expect(ok, `${s.name}: schema not registered at ${uid} with resolver ${proxies[s.resolver]}`);
    schemaRecord[s.name] = uid;
  }

  // 5. Wiring and scaffolding
  console.log("\nWiring and scaffolding");
  const indexer = proxies.EFSIndexer;
  const wiring: [string, string | undefined, string][] = [
    ["indexer.edgeResolver", await view(indexer, "edgeResolver() view returns (address)")(), proxies.EdgeResolver],
    [
      "indexer.mirrorResolver",
      await view(indexer, "mirrorResolver() view returns (address)")(),
      proxies.MirrorResolver,
    ],
    ["indexer.schemaRegistry", await view(indexer, "schemaRegistry() view returns (address)")(), chain.schemaRegistry],
  ];
  for (const [label, live, expected] of wiring) {
    line([label, same(live, expected) ? "OK" : "WRONG", String(live)]);
    expect(same(live, expected), `${label} is ${live}, expected ${expected}`);
  }
  const sealed: boolean | undefined = await view(proxies.SystemAccount, "bootstrapSealed() view returns (bool)")();
  line(["bootstrap", sealed ? "SEALED" : "OPEN", `SystemAccount ${proxies.SystemAccount}`]);
  expect(sealed === true, "SystemAccount bootstrap is not sealed");

  const resolvePath = view(indexer, "resolvePath(bytes32,string) view returns (bytes32)");
  const getAttestation = view(
    chain.eas,
    "getAttestation(bytes32) view returns ((bytes32 uid,bytes32 schema,uint64 time,uint64 expirationTime,uint64 revocationTime,bytes32 refUID,address recipient,address attester,bool revocable,bytes data))",
  );
  const anchors: Record<string, string> = {};
  const uids: string[] = [];
  const paths: string[] = [];
  for (const spec of BOOTSTRAP_SCAFFOLDING) {
    const parent = spec.parentIndex < 0 ? ZeroHash : uids[spec.parentIndex];
    const uid: string =
      (spec.parentIndex < 0
        ? await view(indexer, "rootAnchorUID() view returns (bytes32)")()
        : await resolvePath(parent, spec.name)) ?? ZeroHash;
    uids.push(uid);
    const pathName =
      spec.parentIndex < 0 ? "/" : `${paths[spec.parentIndex] === "/" ? "" : paths[spec.parentIndex]}/${spec.name}`;
    paths.push(pathName);
    anchors[pathName] = uid;
    const attester: string | undefined = uid === ZeroHash ? undefined : (await getAttestation(uid))?.attester;
    const ok = uid !== ZeroHash && same(attester, proxies.SystemAccount);
    line([pathName, ok ? "OK" : "MISSING", uid]);
    expect(ok, `anchor ${pathName}: ${uid === ZeroHash ? "not found" : `attester ${attester} is not SystemAccount`}`);
  }
  const mirrorTransports: string | undefined = await view(
    proxies.MirrorResolver,
    "transportsAnchorUID() view returns (bytes32)",
  )();
  line([
    "mirror.transports",
    same(mirrorTransports, anchors["/transports"]) ? "OK" : "WRONG",
    String(mirrorTransports),
  ]);
  expect(same(mirrorTransports, anchors["/transports"]), `MirrorResolver.transportsAnchorUID is ${mirrorTransports}`);

  // 6. Chain rules (and the per-transaction gas table)
  console.log("\nChain rules");
  const txs: WalkedTx[] = [];
  let baseFeeBlocks = 0;
  // Which blocks to walk. A short chain: all of it. A longer one (a real network): the blocks the
  // prerequisite record names, plus the span of the deployments/<network> receipts, which holds
  // register, bootstrap, seal and smoke too (they run between the proxies and the views).
  const walk = new Set<number>();
  if (latest <= MAX_WALK_BLOCKS) {
    for (let n = 0; n <= latest; n++) walk.add(n);
  } else {
    for (const key of ["schemaRegistry", "eas", "createx"]) {
      const b = (prereqRecord as Record<string, any>)[key]?.blockNumber;
      if (typeof b === "number") walk.add(b);
    }
    const deployBlocks = Object.values(await deployments.all())
      .map(d => d.receipt?.blockNumber)
      .filter((b): b is number => typeof b === "number");
    if (deployBlocks.length === 0) problems.push("no deployment receipts in deployments/<network>; nothing to walk");
    else {
      const [first, last] = [Math.min(...deployBlocks), Math.max(...deployBlocks)];
      if (last - first + 1 > MAX_WALK_BLOCKS) {
        problems.push(`the deploy spans blocks ${first}-${last}, more than this script walks (${MAX_WALK_BLOCKS})`);
      } else for (let n = first; n <= last; n++) walk.add(n);
    }
  }
  const walked = [...walk].sort((a, b) => a - b);
  {
    const wrongFee: string[] = [];
    for (const n of walked) {
      const block = await provider.send("eth_getBlockByNumber", [`0x${n.toString(16)}`, true]);
      if (BigInt(block.baseFeePerGas) === baseFee) baseFeeBlocks++;
      else wrongFee.push(`block ${n}: ${BigInt(block.baseFeePerGas)}`);
      for (const tx of block.transactions) {
        if (!same(tx.from, deployer)) continue; // other senders' transactions are not the deploy's
        const receipt = await provider.send("eth_getTransactionReceipt", [tx.hash]);
        txs.push({
          index: txs.length + 1,
          block: n,
          hash: tx.hash,
          to: tx.to ? getAddress(tx.to) : null,
          input: tx.input,
          gasLimit: BigInt(tx.gas),
          gasUsed: BigInt(receipt.gasUsed),
          gasPrice: BigInt(receipt.effectiveGasPrice),
          status: Number(receipt.status),
          created: receipt.contractAddress ? getAddress(receipt.contractAddress) : null,
          logAddresses: receipt.logs.map((l: { address: string }) => getAddress(l.address)),
          step: "?",
          phase: "other",
        });
      }
    }
    line([
      "base fee",
      wrongFee.length ? "WRONG" : "FIXED",
      `${baseFeeBlocks}/${walked.length} walked blocks at ${baseFee} wei`,
    ]);
    for (const w of wrongFee) problems.push(`base fee moved — ${w}`);
    const overCap = txs.filter(t => t.gasLimit > BigInt(HUMANODE_TX_GAS_CAP));
    const maxLimit = txs.reduce((m, t) => (t.gasLimit > m ? t.gasLimit : m), 0n);
    line(["gas limits", overCap.length ? "OVER CAP" : "OK", `highest ${maxLimit} of ${HUMANODE_TX_GAS_CAP} allowed`]);
    for (const t of overCap) problems.push(`tx ${t.hash} has gas limit ${t.gasLimit}, above ${HUMANODE_TX_GAS_CAP}`);
    const failed = txs.filter(t => t.status !== 1);
    const underpaid = txs.filter(t => t.gasPrice !== baseFee);
    line(["transactions", failed.length ? "FAILED" : "OK", `${txs.length} mined, ${failed.length} reverted`]);
    for (const t of failed) problems.push(`tx ${t.hash} reverted`);
    for (const t of underpaid) problems.push(`tx ${t.hash} paid ${t.gasPrice} wei per gas, not the base fee`);
  }

  if (process.env.EFS_READBACK_OUT) {
    const out = process.env.EFS_READBACK_OUT;
    fs.mkdirSync(out, { recursive: true });
    await labelSteps(txs, { chain, proxies, proxyRecord, viewRecord, prereqRecord });
    const totalGas = txs.reduce((sum, t) => sum + t.gasUsed, 0n);
    const totalFee = txs.reduce((sum, t) => sum + t.gasUsed * t.gasPrice, 0n);
    const record = {
      note: "LOCAL REHEARSAL on anvil. The EFS proxy addresses and schema UIDs below are keyed to anvil's dev account and are NOT the addresses a real Humanode deploy will get. The three prerequisite addresses are deployer-independent.",
      network: network.name,
      chainId: Number(chainId),
      rpcUrl: (network.config as { url?: string }).url,
      block: latest,
      deployer,
      owner: expectedOwner,
      ownerIsDeployerEOA: expectedOwner === getAddress(deployer),
      prerequisites: {
        factory: SAFE_SINGLETON_FACTORY,
        salt: prereqRecord.salt,
        SchemaRegistry: chain.schemaRegistry,
        EAS: chain.eas,
        CreateX: chain.createx,
      },
      proxies: proxyRecord,
      views: viewRecord,
      bytesStores:
        "none — the deploy creates none; EFSBytesStore instances come from uploads (the demo seed, which runs on localhost/hardhat only)",
      schemaUIDs: schemaRecord,
      anchors,
      baseFee: {
        wei: baseFee.toString(),
        gwei: (baseFee / 1_000_000_000n).toString(),
        blocksAtThisFee: baseFeeBlocks,
        blocks: walked.length,
      },
      gas: {
        transactions: txs.length,
        totalGasUsed: totalGas.toString(),
        largestTransaction: txs.reduce((m, t) => (t.gasUsed > m.gasUsed ? t : m), txs[0])?.gasUsed.toString(),
        highestGasLimit: txs.reduce((m, t) => (t.gasLimit > m ? t.gasLimit : m), 0n).toString(),
        totalFeeNative: formatEther(totalFee),
      },
      problems,
    };
    fs.writeFileSync(path.join(out, "deployment-record.json"), JSON.stringify(record, null, 2) + "\n");
    fs.writeFileSync(path.join(out, "gas-per-step.md"), gasTable(txs, baseFee));
    console.log(`\nWrote ${path.join(out, "deployment-record.json")} and ${path.join(out, "gas-per-step.md")}`);
  }

  console.log("");
  if (problems.length === 0) {
    console.log(`✓ "${network.name}" matches this checkout.`);
    return;
  }
  console.log(`${problems.length} problem(s):`);
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
}

/** Name what each walked transaction did, from its target, its calldata and what it created. */
async function labelSteps(
  txs: WalkedTx[],
  known: {
    chain: { eas: string; schemaRegistry: string; createx: string };
    proxies: Record<string, string>;
    proxyRecord: Record<string, Record<string, string>>;
    viewRecord: Record<string, Record<string, string>>;
    prereqRecord: Record<string, any>;
  },
): Promise<void> {
  const nameOf = new Map<string, string>();
  for (const [name, address] of Object.entries(known.proxies)) nameOf.set(address, name);
  const implOf = new Map(Object.entries(known.proxyRecord).map(([name, r]) => [r.implementation, name]));
  const viewOf = new Map(Object.entries(known.viewRecord).map(([name, r]) => [r.address, name]));
  const prereqOf = new Map<string, string>();
  for (const [key, name] of Object.entries({ schemaRegistry: "SchemaRegistry", eas: "EAS", createx: "CreateX" })) {
    if (known.prereqRecord[key]?.txHash) prereqOf.set(known.prereqRecord[key].txHash, name);
  }
  const schemaByUid = new Map(
    SCHEMAS.map(s => [computeSchemaUID(s.fieldString, known.proxies[s.resolver], s.revocable), s.name]),
  );
  const registryIface = new Interface(["function register(string schema, address resolver, bool revocable)"]);
  const easIface = new Interface([
    "function attest((bytes32 schema,(address recipient,uint64 expirationTime,bool revocable,bytes32 refUID,bytes data,uint256 value) data))",
  ]);

  for (const tx of txs) {
    if (prereqOf.has(tx.hash)) {
      tx.phase = "prerequisites";
      tx.step = `deploy ${prereqOf.get(tx.hash)} through the Safe singleton factory`;
    } else if (tx.created && implOf.has(tx.created)) {
      tx.phase = "core";
      tx.step = `deploy ${implOf.get(tx.created)} implementation`;
    } else if (tx.created && viewOf.has(tx.created)) {
      tx.phase = "views";
      tx.step = `deploy ${viewOf.get(tx.created)}`;
    } else if (tx.to === known.chain.createx) {
      tx.phase = "core";
      const proxy = tx.logAddresses.find(a => nameOf.has(a));
      tx.step = `CreateX deployCreate3: ${proxy ? nameOf.get(proxy) : "?"} proxy + ProxyAdmin (initialize inside)`;
    } else if (tx.to === known.chain.schemaRegistry) {
      tx.phase = "core";
      // DATA and WHITEOUT share the empty field string, so the resolver tells them apart.
      const [field, resolver] = registryIface.parseTransaction({ data: tx.input })?.args ?? [];
      const schema = SCHEMAS.find(s => s.fieldString === field && known.proxies[s.resolver] === resolver);
      tx.step = `register schema ${schema?.name ?? "?"}`;
    } else if (tx.to === known.chain.eas) {
      tx.phase = "core";
      const schema = easIface.parseTransaction({ data: tx.input })?.args[0][0] as string;
      tx.step = `smoke attestation: ${schemaByUid.get(schema) ?? "?"}`;
    } else if (tx.to && nameOf.has(tx.to)) {
      tx.phase = "core";
      const contract = nameOf.get(tx.to)!;
      const artifact = await artifacts.readArtifact(contract);
      const fn = new Interface(artifact.abi).parseTransaction({ data: tx.input })?.name ?? "?";
      tx.step = `${contract}.${fn}`;
    }
  }
}

function gasTable(txs: WalkedTx[], baseFee: bigint): string {
  const gwei = baseFee / 1_000_000_000n;
  const at = `at ${gwei.toLocaleString("en-US")} gwei`;
  const fee = (gas: bigint, price = baseFee) =>
    Number(formatEther(gas * price)).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const n = (v: bigint) => v.toLocaleString("en-US");
  const lines = [
    `# Gas per step — EFS v1 on a Humanode-like local chain (${network.name})`,
    "",
    `Every HMND figure is ${at} per gas, the base fee Humanode charged on 2026-12-04. Humanode changes`,
    "its base fee at runtime upgrades; rescale before quoting a cost.",
    "",
    `| # | block | step | gas limit | gas used | HMND ${at} |`,
    "|--:|--:|---|--:|--:|--:|",
    ...txs.map(
      t =>
        `| ${t.index} | ${t.block} | ${t.step} | ${n(t.gasLimit)} | ${n(t.gasUsed)} | ${fee(t.gasUsed, t.gasPrice)} |`,
    ),
    "",
    "## Totals",
    "",
    `| phase | transactions | gas used | HMND ${at} |`,
    "|---|--:|--:|--:|",
  ];
  let total = 0n;
  for (const phase of ["prerequisites", "core", "views", "other"] as const) {
    const of = txs.filter(t => t.phase === phase);
    if (of.length === 0) continue;
    const gas = of.reduce((sum, t) => sum + t.gasUsed, 0n);
    total += gas;
    lines.push(`| ${phase} | ${of.length} | ${n(gas)} | ${fee(gas)} |`);
  }
  lines.push(`| **all** | ${txs.length} | ${n(total)} | ${fee(total)} |`, "");
  const largest = txs.reduce((m, t) => (t.gasUsed > m.gasUsed ? t : m), txs[0]);
  const highest = txs.reduce((m, t) => (t.gasLimit > m.gasLimit ? t : m), txs[0]);
  if (largest) {
    lines.push(
      `Largest transaction: #${largest.index} (${largest.step}) — ${n(largest.gasUsed)} gas, ${fee(largest.gasUsed)} HMND ${at}.`,
      `Highest gas limit sent: #${highest.index} — ${n(highest.gasLimit)} (cap ${n(BigInt(HUMANODE_TX_GAS_CAP))}).`,
      "",
    );
  }
  return lines.join("\n");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
