/**
 * Read-only check of an EFS v1 deployment on any chain (ADR-0072).
 *
 * Proves from the chain alone that the addresses in a record run exactly the bundled v1 code,
 * are wired to each other, have all ten schemas registered, and (for the immutable badge) that
 * every owner is the zero address and the system account is sealed. Sends nothing.
 *
 * Code is compared with immutables zeroed (see bundle.ts), so every immutable and storage value
 * that matters is read back through its getter and compared to what the record implies.
 */
import { type PublicClient, getAddress, parseAbi } from "viem";
import { easAbi, indexerAbi, ownableAbi, schemaRegistryAbi, systemAccountAbi } from "./abis";
import { type V1DeployBundle, codeMatches } from "./bundle";
import { ADMIN_SLOT, IMPLEMENTATION_SLOT, proxyAdminOf } from "./engine";
import type { Address, Hex } from "./plan";
import type { RecordContract, V1DeploymentRecord } from "./record";
import { type ResolverName, SCHEMAS, computeAllSchemaUIDs } from "./schemas";

const ZERO = "0x0000000000000000000000000000000000000000";

const PROXY_TO_IMPL: Record<string, string> = {
  Indexer: "EFSIndexer",
  EdgeResolver: "EdgeResolver",
  MirrorResolver: "MirrorResolver",
  ListResolver: "ListResolver",
  ListEntryResolver: "ListEntryResolver",
  AliasResolver: "AliasResolver",
  WhiteoutResolver: "WhiteoutResolver",
  SystemAccount: "SystemAccount",
};

const viewGetters = parseAbi([
  "function indexer() view returns (address)",
  "function eas() view returns (address)",
  "function edgeResolver() view returns (address)",
  "function whiteoutResolver() view returns (address)",
  "function schemaRegistry() view returns (address)",
  "function dataSchemaUID() view returns (bytes32)",
  "function systemAccount() view returns (address)",
  "function resolver() view returns (address)",
  "function LIST_SCHEMA_UID() view returns (bytes32)",
  "function LIST_ENTRY_SCHEMA_UID() view returns (bytes32)",
  "function getEAS() view returns (address)",
]);

export interface VerifyResult {
  /** Every address runs the bundled code and is wired as the record says. */
  codeOk: boolean;
  /** codeOk, the system account is sealed, and every one of the 11 owners is the zero address. */
  immutable: boolean;
  problems: string[];
  /** Owner roles still held, by label. Empty when immutable. */
  owners: { label: string; owner: Address }[];
}

function slotAddress(word: Hex | undefined): Address {
  if (!word || word === "0x") return ZERO;
  return getAddress(`0x${word.slice(-40)}`);
}

export async function verifyDeployment(
  client: PublicClient,
  bundle: V1DeployBundle,
  record: V1DeploymentRecord,
): Promise<VerifyResult> {
  const problems: string[] = [];
  const owners: VerifyResult["owners"] = [];
  const c = record.contracts;
  const same = (a: string, b: string) => getAddress(a) === getAddress(b);
  const call = async <T>(address: Address, fn: string, args: unknown[] = [], abi: readonly unknown[] = viewGetters): Promise<T | undefined> => {
    try {
      return (await client.readContract({ address, abi: abi as any, functionName: fn, args } as any)) as T;
    } catch {
      problems.push(`${address}.${fn}() could not be read.`);
      return undefined;
    }
  };

  const chainId = await client.getChainId();
  if (chainId !== record.chainId) problems.push(`The RPC is chain ${chainId}, but the record is for chain ${record.chainId}.`);

  // EAS: either bundled code we deployed, or an existing EAS bound to the recorded registry.
  const easCode = await client.getCode({ address: record.eas });
  if (!easCode || easCode === "0x") problems.push(`No contract at EAS ${record.eas}.`);
  else if (!codeMatches(bundle, "EAS", easCode)) {
    const v = await call<string>(record.eas, "version", [], easAbi);
    if (v === undefined) problems.push(`${record.eas} does not answer as EAS.`);
  }
  const boundRegistry = await call<Address>(record.eas, "getSchemaRegistry", [], easAbi);
  if (boundRegistry && !same(boundRegistry, record.schemaRegistry)) {
    problems.push(`EAS uses registry ${boundRegistry}, not the recorded ${record.schemaRegistry}.`);
  }

  // Proxies: proxy code, implementation code, implementation's EAS, ProxyAdmin code + owner.
  for (const [name, impl] of Object.entries(PROXY_TO_IMPL)) {
    const proxy = c[name as RecordContract];
    const code = await client.getCode({ address: proxy });
    if (!codeMatches(bundle, "TransparentUpgradeableProxy", code)) {
      problems.push(`${name} at ${proxy} is not the bundled proxy.`);
      continue;
    }
    const [implWord, adminWord] = await Promise.all([
      client.getStorageAt({ address: proxy, slot: IMPLEMENTATION_SLOT }),
      client.getStorageAt({ address: proxy, slot: ADMIN_SLOT }),
    ]);
    const implAddr = slotAddress(implWord);
    if (!codeMatches(bundle, impl, await client.getCode({ address: implAddr }))) {
      problems.push(`${name}'s implementation ${implAddr} is not the bundled ${impl}.`);
    }
    const implEas = await call<Address>(implAddr, "getEAS");
    if (implEas && !same(implEas, record.eas)) problems.push(`${name}'s implementation uses EAS ${implEas}.`);
    const admin = slotAddress(adminWord);
    if (admin !== proxyAdminOf(proxy) || !codeMatches(bundle, "ProxyAdmin", await client.getCode({ address: admin }))) {
      problems.push(`${name}'s admin ${admin} is not the ProxyAdmin the proxy created.`);
    }
    const adminOwner = await call<Address>(admin, "owner", [], ownableAbi);
    if (adminOwner && adminOwner !== ZERO) owners.push({ label: `${name} upgrades`, owner: adminOwner });
  }

  // Schema UIDs follow from the resolver proxies; each must be registered to that proxy.
  const resolverAddr: Record<ResolverName, Address> = {
    EFSIndexer: c.Indexer,
    EdgeResolver: c.EdgeResolver,
    MirrorResolver: c.MirrorResolver,
    ListResolver: c.ListResolver,
    ListEntryResolver: c.ListEntryResolver,
    AliasResolver: c.AliasResolver,
    WhiteoutResolver: c.WhiteoutResolver,
  };
  const uids = computeAllSchemaUIDs(resolverAddr);
  for (const s of SCHEMAS) {
    const rec = await call<{ uid: Hex; resolver: Address }>(record.schemaRegistry, "getSchema", [uids[s.name]], schemaRegistryAbi);
    if (rec && rec.uid !== uids[s.name]) problems.push(`The ${s.name} schema is not registered.`);
  }

  // Indexer wiring and its schema UIDs.
  const idx = c.Indexer;
  const wiring: [string, unknown][] = [
    ["ANCHOR_SCHEMA_UID", uids.ANCHOR],
    ["PROPERTY_SCHEMA_UID", uids.PROPERTY],
    ["DATA_SCHEMA_UID", uids.DATA],
    ["PIN_SCHEMA_UID", uids.PIN],
    ["TAG_SCHEMA_UID", uids.TAG],
    ["MIRROR_SCHEMA_UID", uids.MIRROR],
    ["edgeResolver", c.EdgeResolver],
    ["mirrorResolver", c.MirrorResolver],
    ["schemaRegistry", record.schemaRegistry],
  ];
  for (const [fn, want] of wiring) {
    const got = await call<string>(idx, fn, [], indexerAbi);
    if (got !== undefined && String(got).toLowerCase() !== String(want).toLowerCase()) {
      problems.push(`Indexer.${fn}() is ${got}, expected ${want}.`);
    }
  }

  // Views: code + every constructor value.
  const viewChecks: [RecordContract, string, [string, unknown][]][] = [
    ["EFSFileView", "EFSFileView", [["indexer", idx], ["eas", record.eas], ["edgeResolver", c.EdgeResolver], ["whiteoutResolver", c.WhiteoutResolver]]],
    [
      "EFSRouter",
      "EFSRouter",
      [
        ["indexer", idx],
        ["eas", record.eas],
        ["edgeResolver", c.EdgeResolver],
        ["schemaRegistry", record.schemaRegistry],
        ["dataSchemaUID", uids.DATA],
        ["systemAccount", c.SystemAccount],
        ["whiteoutResolver", c.WhiteoutResolver],
      ],
    ],
    ["ListReader", "ListReader", [["eas", record.eas], ["resolver", c.ListEntryResolver], ["LIST_SCHEMA_UID", uids.LIST], ["LIST_ENTRY_SCHEMA_UID", uids.LIST_ENTRY]]],
  ];
  for (const [key, contract, getters] of viewChecks) {
    if (!codeMatches(bundle, contract, await client.getCode({ address: c[key] }))) {
      problems.push(`${key} at ${c[key]} is not the bundled ${contract}.`);
      continue;
    }
    for (const [fn, want] of getters) {
      const got = await call<string>(c[key], fn);
      if (got !== undefined && String(got).toLowerCase() !== String(want).toLowerCase()) {
        problems.push(`${key}.${fn}() is ${got}, expected ${want}.`);
      }
    }
  }

  // Ownable contracts and the system account's seals.
  for (const name of ["Indexer", "MirrorResolver", "SystemAccount"] as const) {
    const o = await call<Address>(c[name], "owner", [], ownableAbi);
    if (o && o !== ZERO) owners.push({ label: `${name} settings`, owner: o });
  }
  const sealed = await call<boolean>(c.SystemAccount, "bootstrapSealed", [], systemAccountAbi);
  const modulesSealed = await call<boolean>(c.SystemAccount, "modulesSealed", [], systemAccountAbi);

  const codeOk = problems.length === 0;
  return { codeOk, immutable: codeOk && owners.length === 0 && sealed === true && modulesSealed === true, problems, owners };
}
