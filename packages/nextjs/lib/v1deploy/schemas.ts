/**
 * The v1 schema set and bootstrap tree, as the browser deploy engine registers them (ADR-0072).
 *
 * These copy `packages/hardhat/deploy-lib/schemas.ts` (SCHEMAS, RESOLVERS) and
 * `deploy-lib/orchestrate.ts` (BOOTSTRAP_SCAFFOLDING). The hardhat test
 * `test/V1BrowserDeploy.test.ts` asserts the copies match field for field, so they can't drift.
 * Field strings and revocable flags hash into the schema UIDs: never edit one here alone.
 */
import { encodePacked, keccak256 } from "viem";

export type ResolverName =
  | "EFSIndexer"
  | "EdgeResolver"
  | "MirrorResolver"
  | "ListResolver"
  | "ListEntryResolver"
  | "AliasResolver"
  | "WhiteoutResolver";

/** Proxied contracts, in deploy order: the seven resolvers, then SystemAccount (in no schema UID). */
export type ProxiedName = ResolverName | "SystemAccount";

export const RESOLVERS: readonly ResolverName[] = [
  "EFSIndexer",
  "EdgeResolver",
  "MirrorResolver",
  "ListResolver",
  "ListEntryResolver",
  "AliasResolver",
  "WhiteoutResolver",
];

export const PROXIED: readonly ProxiedName[] = [...RESOLVERS, "SystemAccount"];

export type SchemaName =
  | "ANCHOR"
  | "PROPERTY"
  | "DATA"
  | "PIN"
  | "TAG"
  | "MIRROR"
  | "LIST"
  | "LIST_ENTRY"
  | "REDIRECT"
  | "WHITEOUT";

export interface SchemaDef {
  name: SchemaName;
  fieldString: string;
  revocable: boolean;
  resolver: ResolverName;
}

export const SCHEMAS: readonly SchemaDef[] = [
  { name: "ANCHOR", fieldString: "string name, bytes32 forSchema", revocable: false, resolver: "EFSIndexer" },
  { name: "PROPERTY", fieldString: "string value", revocable: false, resolver: "EFSIndexer" },
  { name: "DATA", fieldString: "", revocable: false, resolver: "EFSIndexer" },
  { name: "PIN", fieldString: "bytes32 definition", revocable: true, resolver: "EdgeResolver" },
  { name: "TAG", fieldString: "bytes32 definition, int256 weight", revocable: true, resolver: "EdgeResolver" },
  {
    name: "MIRROR",
    fieldString: "bytes32 transportDefinition, string uri",
    revocable: true,
    resolver: "MirrorResolver",
  },
  {
    name: "LIST",
    fieldString: "bool allowsDuplicates, bool appendOnly, uint8 targetType, bytes32 targetSchema, uint256 maxEntries",
    revocable: false,
    resolver: "ListResolver",
  },
  {
    name: "LIST_ENTRY",
    fieldString: "bytes32 listUID, bytes32 target",
    revocable: true,
    resolver: "ListEntryResolver",
  },
  { name: "REDIRECT", fieldString: "bytes32 target, uint16 kind", revocable: true, resolver: "AliasResolver" },
  { name: "WHITEOUT", fieldString: "", revocable: true, resolver: "WhiteoutResolver" },
];

/** EAS: `UID = keccak256(abi.encodePacked(schema, resolver, revocable))`. */
export function computeSchemaUID(fieldString: string, resolver: `0x${string}`, revocable: boolean): `0x${string}` {
  return keccak256(encodePacked(["string", "address", "bool"], [fieldString, resolver, revocable]));
}

export function computeAllSchemaUIDs(proxies: Record<ResolverName, `0x${string}`>): Record<SchemaName, `0x${string}`> {
  const out = {} as Record<SchemaName, `0x${string}`>;
  for (const s of SCHEMAS) out[s.name] = computeSchemaUID(s.fieldString, proxies[s.resolver], s.revocable);
  return out;
}

/** The scaffolding SystemAccount.bootstrap authors: root → tags, transports → 12 transports, tags/system. */
export const BOOTSTRAP_SCAFFOLDING: readonly { name: string; parentIndex: number }[] = [
  { name: "root", parentIndex: -1 },
  { name: "tags", parentIndex: 0 },
  { name: "transports", parentIndex: 0 },
  { name: "onchain", parentIndex: 2 },
  { name: "ipfs", parentIndex: 2 },
  { name: "arweave", parentIndex: 2 },
  { name: "magnet", parentIndex: 2 },
  { name: "https", parentIndex: 2 },
  { name: "ftp", parentIndex: 2 },
  { name: "s3", parentIndex: 2 },
  { name: "gs", parentIndex: 2 },
  { name: "dat", parentIndex: 2 },
  { name: "rsync", parentIndex: 2 },
  { name: "bittorrent", parentIndex: 2 },
  { name: "data", parentIndex: 2 },
  { name: "system", parentIndex: 1 },
];
