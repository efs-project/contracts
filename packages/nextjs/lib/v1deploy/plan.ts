/**
 * The address plan for a browser deploy of EFS v1 (ADR-0072).
 *
 * The schema UIDs hash in the resolver proxy addresses, and the resolvers are initialized with those
 * UIDs, so every address must be known before the first transaction. The Sepolia deploy gets that
 * from CREATE3 through CreateX. A browser deploy can't count on CreateX being on the chain, so it uses
 * plain CREATE from a key nobody else uses: contract N is created at the key's nonce N, and its address
 * is a function of (key, nonce). The engine checks the nonce before every creation and stops if
 * anything else used one.
 */
import {
  aliasResolverAbi,
  constructorParams,
  edgeResolverAbi,
  indexerAbi,
  listEntryResolverAbi,
  listResolverAbi,
  mirrorResolverAbi,
  systemAccountAbi,
  whiteoutResolverAbi,
} from "./abis";
import type { V1DeployBundle } from "./bundle";
import {
  PROXIED,
  type ProxiedName,
  RESOLVERS,
  type ResolverName,
  type SchemaName,
  computeAllSchemaUIDs,
} from "./schemas";
import { encodeAbiParameters, encodeFunctionData, getContractAddress } from "viem";

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

/** One contract creation at a fixed nonce. */
export interface PlannedCreation {
  id: string;
  label: string;
  nonce: number;
  address: Address;
  /** Bundle entry whose runtime fingerprint the deployed code must match. */
  contract: string;
  data: Hex;
}

export interface DeployPlan {
  chainId: number;
  deployer: Address;
  startNonce: number;
  eas: Address;
  schemaRegistry: Address;
  /** True when this plan deploys its own EAS + SchemaRegistry. */
  deploysEas: boolean;
  impls: Record<ProxiedName, Address>;
  proxies: Record<ProxiedName, Address>;
  views: { EFSFileView: Address; EFSRouter: Address; ListReader: Address };
  schemaUIDs: Record<SchemaName, Hex>;
  creations: PlannedCreation[];
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
const ZERO_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

function creationCode(
  bundle: V1DeployBundle,
  contract: string,
  params: readonly unknown[],
  args: readonly unknown[],
): Hex {
  const entry = bundle.contracts[contract];
  if (!entry) throw new Error(`The deploy bundle has no ${contract}.`);
  const encoded = params.length === 0 ? "" : encodeAbiParameters(params as any, args as any).slice(2);
  return `${entry.bytecode}${encoded}` as Hex;
}

/** Each proxy's initialize() call, in terms of the planned addresses and UIDs. */
export function initCalldata(
  name: ProxiedName,
  deployer: Address,
  proxies: Record<ProxiedName, Address>,
  uids: Record<SchemaName, Hex>,
  schemaRegistry: Address,
): Hex {
  switch (name) {
    case "EFSIndexer":
      return encodeFunctionData({
        abi: indexerAbi,
        functionName: "initialize",
        args: [uids.ANCHOR, uids.PROPERTY, uids.DATA, deployer],
      });
    case "EdgeResolver":
      return encodeFunctionData({
        abi: edgeResolverAbi,
        functionName: "initialize",
        args: [uids.PIN, uids.TAG, proxies.EFSIndexer, schemaRegistry],
      });
    case "MirrorResolver":
      return encodeFunctionData({
        abi: mirrorResolverAbi,
        functionName: "initialize",
        args: [proxies.EFSIndexer, deployer],
      });
    case "ListResolver":
      return encodeFunctionData({ abi: listResolverAbi, functionName: "initialize", args: [] });
    case "ListEntryResolver":
      return encodeFunctionData({ abi: listEntryResolverAbi, functionName: "initialize", args: [uids.LIST] });
    case "AliasResolver":
      return encodeFunctionData({ abi: aliasResolverAbi, functionName: "initialize", args: [uids.DATA, uids.ANCHOR] });
    case "WhiteoutResolver":
      return encodeFunctionData({ abi: whiteoutResolverAbi, functionName: "initialize", args: [proxies.EFSIndexer] });
    case "SystemAccount":
      return encodeFunctionData({ abi: systemAccountAbi, functionName: "initialize", args: [deployer] });
  }
}

/**
 * Plan every creation. `existingEas` reuses an EAS already on the chain (its registry is passed too,
 * read from `EAS.getSchemaRegistry()` by the caller); otherwise the plan deploys both first.
 */
export function buildDeployPlan(args: {
  bundle: V1DeployBundle;
  chainId: number;
  deployer: Address;
  startNonce: number;
  existingEas?: { eas: Address; schemaRegistry: Address };
}): DeployPlan {
  const { bundle, chainId, deployer, startNonce, existingEas } = args;
  let nonce = startNonce;
  const at = (n: number) => getContractAddress({ from: deployer, nonce: BigInt(n) });
  const creations: PlannedCreation[] = [];

  let eas: Address;
  let schemaRegistry: Address;
  if (existingEas) {
    ({ eas, schemaRegistry } = existingEas);
  } else {
    schemaRegistry = at(nonce);
    creations.push({
      id: "create:SchemaRegistry",
      label: "Deploy the EAS schema registry",
      nonce: nonce++,
      address: schemaRegistry,
      contract: "SchemaRegistry",
      data: creationCode(bundle, "SchemaRegistry", [], []),
    });
    eas = at(nonce);
    creations.push({
      id: "create:EAS",
      label: "Deploy EAS",
      nonce: nonce++,
      address: eas,
      contract: "EAS",
      data: creationCode(bundle, "EAS", constructorParams.EAS, [schemaRegistry]),
    });
  }

  // Impl at nonce k, its proxy at k + 1, for each proxied contract in order.
  const impls = {} as Record<ProxiedName, Address>;
  const proxies = {} as Record<ProxiedName, Address>;
  const base = nonce;
  PROXIED.forEach((name, i) => {
    impls[name] = at(base + 2 * i);
    proxies[name] = at(base + 2 * i + 1);
  });
  const schemaUIDs = computeAllSchemaUIDs(
    Object.fromEntries(RESOLVERS.map(r => [r, proxies[r]])) as Record<ResolverName, Address>,
  );

  for (const name of PROXIED) {
    creations.push({
      id: `create:${name}:impl`,
      label: `Deploy ${name}`,
      nonce: nonce++,
      address: impls[name],
      contract: name,
      data: creationCode(bundle, name, constructorParams.impl, [eas]),
    });
    creations.push({
      id: `create:${name}:proxy`,
      label: `Deploy and initialize the ${name} proxy`,
      nonce: nonce++,
      address: proxies[name],
      contract: "TransparentUpgradeableProxy",
      data: creationCode(bundle, "TransparentUpgradeableProxy", constructorParams.TransparentUpgradeableProxy, [
        impls[name],
        deployer,
        initCalldata(name, deployer, proxies, schemaUIDs, schemaRegistry),
      ]),
    });
  }

  // The three stateless views. EFSFileView's constructor reads indexer.getEAS(), which the indexer
  // proxy answers from its implementation's immutable as soon as it exists.
  const viewSpecs = [
    {
      name: "EFSFileView" as const,
      params: constructorParams.EFSFileView,
      args: [proxies.EFSIndexer, proxies.EdgeResolver, proxies.WhiteoutResolver],
    },
    {
      name: "EFSRouter" as const,
      params: constructorParams.EFSRouter,
      args: [
        proxies.EFSIndexer,
        eas,
        proxies.EdgeResolver,
        schemaRegistry,
        schemaUIDs.DATA,
        proxies.SystemAccount,
        proxies.WhiteoutResolver,
      ],
    },
    {
      name: "ListReader" as const,
      params: constructorParams.ListReader,
      args: [eas, proxies.ListEntryResolver, schemaUIDs.LIST, schemaUIDs.LIST_ENTRY],
    },
  ];
  const views = {} as DeployPlan["views"];
  for (const v of viewSpecs) {
    views[v.name] = at(nonce);
    creations.push({
      id: `create:${v.name}`,
      label: `Deploy ${v.name}`,
      nonce: nonce++,
      address: views[v.name],
      contract: v.name,
      data: creationCode(bundle, v.name, v.params, v.args),
    });
  }

  return {
    chainId,
    deployer,
    startNonce,
    eas,
    schemaRegistry,
    deploysEas: !existingEas,
    impls,
    proxies,
    views,
    schemaUIDs,
    creations,
  };
}

export { ZERO_ADDRESS, ZERO_HASH };
