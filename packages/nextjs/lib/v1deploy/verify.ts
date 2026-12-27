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
import {
  aliasResolverAbi,
  easAbi,
  edgeResolverAbi,
  indexerAbi,
  listEntryResolverAbi,
  listResolverAbi,
  mirrorResolverAbi,
  ownableAbi,
  schemaRegistryAbi,
  systemAccountAbi,
  whiteoutResolverAbi,
} from "./abis";
import { type V1DeployBundle, codeMatches } from "./bundle";
import { ADMIN_SLOT, IMPLEMENTATION_SLOT, checkScaffolding, proxyAdminOf, slotAddress } from "./onchain";
import type { Address, Hex } from "./plan";
import { checkProvenance, deployerLensHolds } from "./provenance";
import type { RecordContract, V1DeploymentRecord } from "./record";
import { type ResolverName, SCHEMAS, computeAllSchemaUIDs } from "./schemas";
import { type PublicClient, getAddress, parseAbi } from "viem";

const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000";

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
  /** Every EFS address runs the bundled code and is wired and bootstrapped as the record says. */
  codeOk: boolean;
  /** EAS and its schema registry run the code this bundle deploys. An EAS that was already on the
   * chain usually doesn't (other compiler settings), and can't be proven from its code alone. */
  easVerified: boolean;
  /** The record lists every transaction its deploy key sent and each is one the deploy makes, so
   * nothing outside the bundled code was ever written (provenance.ts). */
  proven: boolean;
  /** Same policy for local deployments and pasted records. */
  defaultLenses: Address[];
  /** codeOk, easVerified and proven, the system account sealed with no modules, and all 11 owners zero. */
  immutable: boolean;
  problems: string[];
  /** Why the history couldn't be proven, when it couldn't. */
  provenanceProblems: string[];
  /** Empty owners only proves renunciation if every role was read. */
  ownersComplete: boolean;
  owners: { address: Address; label: string; owner: Address }[];
}

export async function verifyDeployment(
  client: PublicClient,
  bundle: V1DeployBundle,
  record: V1DeploymentRecord,
): Promise<VerifyResult> {
  const problems: string[] = [];
  const provenanceProblems: string[] = [];
  const owners: VerifyResult["owners"] = [];
  let ownersRead = 0;
  const c = record.contracts;
  const same = (a: string, b: string) => getAddress(a) === getAddress(b);
  const call = async <T>(
    address: Address,
    fn: string,
    args: unknown[] = [],
    abi: readonly unknown[] = viewGetters,
  ): Promise<T | undefined> => {
    try {
      return (await client.readContract({ address, abi: abi as any, functionName: fn, args } as any)) as T;
    } catch {
      problems.push(`${address}.${fn}() could not be read.`);
      return undefined;
    }
  };

  const chainId = await client.getChainId();
  if (chainId !== record.chainId)
    problems.push(`The RPC is chain ${chainId}, but the record is for chain ${record.chainId}.`);

  // EAS: bundled code we deployed, or an existing EAS bound to the recorded registry (unverified).
  const easCode = await client.getCode({ address: record.eas });
  const registryCode = await client.getCode({ address: record.schemaRegistry });
  if (!easCode || easCode === "0x") problems.push(`No contract at EAS ${record.eas}.`);
  if (!registryCode || registryCode === "0x")
    problems.push(`No contract at the schema registry ${record.schemaRegistry}.`);
  const easVerified = codeMatches(bundle, "EAS", easCode) && codeMatches(bundle, "SchemaRegistry", registryCode);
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
    // The proxy's admin is also an immutable (masked in the fingerprint): it must be the same ProxyAdmin.
    const tup = bundle.contracts.TransparentUpgradeableProxy;
    for (const { start, length } of tup.immutables) {
      const word = `0x${code!.slice(2 + 2 * start, 2 + 2 * (start + length))}`;
      if (slotAddress(word as Hex) !== proxyAdminOf(proxy)) problems.push(`${name}'s proxy code names another admin.`);
    }
    const admin = slotAddress(adminWord);
    if (admin !== proxyAdminOf(proxy) || !codeMatches(bundle, "ProxyAdmin", await client.getCode({ address: admin }))) {
      problems.push(`${name}'s admin ${admin} is not the ProxyAdmin the proxy created.`);
    }
    const adminOwner = await call<Address>(admin, "owner", [], ownableAbi);
    if (adminOwner) ownersRead++;
    if (adminOwner && adminOwner !== ZERO)
      owners.push({ address: admin, label: `${name} upgrades`, owner: adminOwner });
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
    const rec = await call<{ uid: Hex; resolver: Address; revocable: boolean; schema: string }>(
      record.schemaRegistry,
      "getSchema",
      [uids[s.name]],
      schemaRegistryAbi,
    );
    if (!rec) continue;
    if (rec.uid !== uids[s.name]) problems.push(`The ${s.name} schema is not registered.`);
    else if (
      !same(rec.resolver, resolverAddr[s.resolver]) ||
      rec.revocable !== s.revocable ||
      rec.schema !== s.fieldString
    ) {
      problems.push(`The registry's ${s.name} schema record doesn't match v1's.`);
    }
  }

  // What each resolver proxy was initialized with.
  const resolverChecks: [Address, readonly unknown[], string, unknown][] = [
    [c.EdgeResolver, edgeResolverAbi, "PIN_SCHEMA_UID", uids.PIN],
    [c.EdgeResolver, edgeResolverAbi, "TAG_SCHEMA_UID", uids.TAG],
    [c.EdgeResolver, edgeResolverAbi, "indexer", c.Indexer],
    [c.EdgeResolver, edgeResolverAbi, "schemaRegistry", record.schemaRegistry],
    [c.MirrorResolver, mirrorResolverAbi, "indexer", c.Indexer],
    [c.ListResolver, listResolverAbi, "listSchemaUID", uids.LIST],
    [c.ListEntryResolver, listEntryResolverAbi, "LIST_SCHEMA_UID", uids.LIST],
    [c.ListEntryResolver, listEntryResolverAbi, "listEntrySchemaUID", uids.LIST_ENTRY],
    [c.AliasResolver, aliasResolverAbi, "dataSchemaUID", uids.DATA],
    [c.AliasResolver, aliasResolverAbi, "anchorSchemaUID", uids.ANCHOR],
    [c.AliasResolver, aliasResolverAbi, "redirectSchemaUID", uids.REDIRECT],
    [c.WhiteoutResolver, whiteoutResolverAbi, "indexer", c.Indexer],
    [c.WhiteoutResolver, whiteoutResolverAbi, "anchorSchemaUID", uids.ANCHOR],
    [c.WhiteoutResolver, whiteoutResolverAbi, "whiteoutSchemaUID", uids.WHITEOUT],
  ];
  for (const [address, abi, fn, want] of resolverChecks) {
    const got = await call<string>(address, fn, [], abi);
    if (got !== undefined && String(got).toLowerCase() !== String(want).toLowerCase()) {
      problems.push(`${address}.${fn}() is ${got}, expected ${want}.`);
    }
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
    // Sorting is deferred in v1: the deploy wires no overlay and sets no sorts anchor.
    ["sortOverlay", ZERO],
    ["SORT_INFO_SCHEMA_UID", ZERO_HASH],
    ["sortsAnchorUID", ZERO_HASH],
  ];
  for (const [fn, want] of wiring) {
    const got = await call<string>(idx, fn, [], indexerAbi);
    if (got !== undefined && String(got).toLowerCase() !== String(want).toLowerCase()) {
      problems.push(`Indexer.${fn}() is ${got}, expected ${want}.`);
    }
  }

  // Views: code + every constructor value.
  const viewChecks: [RecordContract, string, [string, unknown][]][] = [
    [
      "EFSFileView",
      "EFSFileView",
      [
        ["indexer", idx],
        ["eas", record.eas],
        ["edgeResolver", c.EdgeResolver],
        ["whiteoutResolver", c.WhiteoutResolver],
      ],
    ],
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
    [
      "ListReader",
      "ListReader",
      [
        ["eas", record.eas],
        ["resolver", c.ListEntryResolver],
        ["LIST_SCHEMA_UID", uids.LIST],
        ["LIST_ENTRY_SCHEMA_UID", uids.LIST_ENTRY],
      ],
    ],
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
    if (o) ownersRead++;
    if (o && o !== ZERO) owners.push({ address: c[name], label: `${name} settings`, owner: o });
  }
  const sealed = await call<boolean>(c.SystemAccount, "bootstrapSealed", [], systemAccountAbi);
  const modulesSealed = await call<boolean>(c.SystemAccount, "modulesSealed", [], systemAccountAbi);
  const modules = await call<Address[]>(c.SystemAccount, "getAuthorizedModules", [], systemAccountAbi);
  if (modules && modules.length > 0) problems.push(`The system account authorizes modules ${modules.join(", ")}.`);

  // The scaffolding the system lens shows must be the system account's own, and the mirror
  // resolver must point at that /transports.
  let bound: Hex | undefined;
  try {
    const scaffold = await checkScaffolding(client, {
      indexer: c.Indexer,
      eas: record.eas,
      systemAccount: c.SystemAccount,
      anchorSchemaUID: uids.ANCHOR,
    });
    problems.push(...scaffold.problems);
    bound = await call<Hex>(c.MirrorResolver, "transportsAnchorUID", [], mirrorResolverAbi);
    if (bound !== undefined && bound !== scaffold.transportsUID) {
      problems.push(`MirrorResolver.transportsAnchorUID() is ${bound}, not the system account's /transports.`);
    }
  } catch {
    problems.push("The bootstrap folders could not be read.");
  }

  const codeOk = problems.length === 0;
  let proven = false;
  if (codeOk && bound) {
    const prov = await checkProvenance(client, bundle, record, bound);
    proven = prov.proven;
    provenanceProblems.push(...prov.problems);
  }
  const ownersComplete = ownersRead === 11;
  const immutable =
    codeOk &&
    easVerified &&
    proven &&
    ownersComplete &&
    owners.length === 0 &&
    sealed === true &&
    modulesSealed === true;
  // checkProvenance also checks the deployer's CREATE addresses against the plan.
  const defaultLenses = proven && (await deployerLensHolds(client, record)) ? [record.deployer] : [];
  return {
    codeOk,
    easVerified,
    proven,
    defaultLenses,
    immutable,
    problems,
    provenanceProblems,
    owners,
    ownersComplete,
  };
}
