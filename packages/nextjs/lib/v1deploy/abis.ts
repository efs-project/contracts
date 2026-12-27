/**
 * The ABI fragments the browser deploy engine calls (ADR-0072). Hand-written so the deploy page
 * doesn't load every full ABI; `test/V1BrowserDeploy.test.ts` (hardhat) checks each selector
 * exists in the compiled contract it targets.
 */
import { parseAbi } from "viem";

export const schemaRegistryAbi = parseAbi([
  "function register(string schema, address resolver, bool revocable) returns (bytes32)",
  "function getSchema(bytes32 uid) view returns ((bytes32 uid, address resolver, bool revocable, string schema))",
]);

export const easAbi = parseAbi([
  "function getSchemaRegistry() view returns (address)",
  "function version() view returns (string)",
  "function getAttestation(bytes32 uid) view returns ((bytes32 uid, bytes32 schema, uint64 time, uint64 expirationTime, uint64 revocationTime, bytes32 refUID, address recipient, address attester, bool revocable, bytes data))",
]);

export const indexerAbi = parseAbi([
  "function initialize(bytes32 anchorSchemaUID, bytes32 propertySchemaUID, bytes32 dataSchemaUID, address owner_)",
  "function wireContracts(address _edgeResolver, bytes32 _pinSchemaUID, bytes32 _tagSchemaUID, address _sortOverlay, bytes32 _sortInfoSchemaUID, address _mirrorResolver, bytes32 _mirrorSchemaUID, address _schemaRegistry)",
  "function edgeResolver() view returns (address)",
  "function mirrorResolver() view returns (address)",
  "function schemaRegistry() view returns (address)",
  "function rootAnchorUID() view returns (bytes32)",
  "function resolvePath(bytes32 parentUID, string name) view returns (bytes32)",
  "function ANCHOR_SCHEMA_UID() view returns (bytes32)",
  "function PROPERTY_SCHEMA_UID() view returns (bytes32)",
  "function DATA_SCHEMA_UID() view returns (bytes32)",
  "function PIN_SCHEMA_UID() view returns (bytes32)",
  "function TAG_SCHEMA_UID() view returns (bytes32)",
  "function MIRROR_SCHEMA_UID() view returns (bytes32)",
  "function getEAS() view returns (address)",
  "function sortOverlay() view returns (address)",
  "function SORT_INFO_SCHEMA_UID() view returns (bytes32)",
  "function sortsAnchorUID() view returns (bytes32)",
]);

export const edgeResolverAbi = parseAbi([
  "function initialize(bytes32 pinSchemaUID, bytes32 tagSchemaUID, address indexer_, address schemaRegistry_)",
  "function PIN_SCHEMA_UID() view returns (bytes32)",
  "function TAG_SCHEMA_UID() view returns (bytes32)",
  "function indexer() view returns (address)",
  "function schemaRegistry() view returns (address)",
]);

export const mirrorResolverAbi = parseAbi([
  "function initialize(address indexer_, address owner_)",
  "function setTransportsAnchor(bytes32 uid)",
  "function transportsAnchorUID() view returns (bytes32)",
  "function indexer() view returns (address)",
]);

export const listResolverAbi = parseAbi(["function initialize()", "function listSchemaUID() view returns (bytes32)"]);

export const listEntryResolverAbi = parseAbi([
  "function initialize(bytes32 listSchemaUID)",
  "function listEntrySchemaUID() view returns (bytes32)",
  "function LIST_SCHEMA_UID() view returns (bytes32)",
]);

export const aliasResolverAbi = parseAbi([
  "function initialize(bytes32 dataSchemaUID_, bytes32 anchorSchemaUID_)",
  "function redirectSchemaUID() view returns (bytes32)",
  "function dataSchemaUID() view returns (bytes32)",
  "function anchorSchemaUID() view returns (bytes32)",
]);

export const whiteoutResolverAbi = parseAbi([
  "function initialize(address indexer_)",
  "function whiteoutSchemaUID() view returns (bytes32)",
  "function indexer() view returns (address)",
  "function anchorSchemaUID() view returns (bytes32)",
]);

export const systemAccountAbi = parseAbi([
  "function initialize(address owner_)",
  "function bootstrap(address indexer, bytes32 anchorSchemaUID, (string name, int256 parentIndex, bytes32 anchorSchemaToRegister)[] specs) returns (bytes32[])",
  "function seal()",
  "function sealModules()",
  "function bootstrapSealed() view returns (bool)",
  "function modulesSealed() view returns (bool)",
  "function getAuthorizedModules() view returns (address[])",
]);

/** OwnableUpgradeable (EFSIndexer, MirrorResolver, SystemAccount) and OZ v5 ProxyAdmin share these. */
export const ownableAbi = parseAbi(["function owner() view returns (address)", "function renounceOwnership()"]);

/** Constructor parameter lists, for encoding creation code. */
export const constructorParams = {
  SchemaRegistry: [],
  EAS: [{ type: "address", name: "registry" }],
  impl: [{ type: "address", name: "eas" }],
  TransparentUpgradeableProxy: [
    { type: "address", name: "_logic" },
    { type: "address", name: "initialOwner" },
    { type: "bytes", name: "_data" },
  ],
  EFSFileView: [
    { type: "address", name: "_indexer" },
    { type: "address", name: "_edgeResolver" },
    { type: "address", name: "_whiteoutResolver" },
  ],
  EFSRouter: [
    { type: "address", name: "_indexer" },
    { type: "address", name: "_eas" },
    { type: "address", name: "_edgeResolver" },
    { type: "address", name: "_schemaRegistry" },
    { type: "bytes32", name: "_dataSchemaUID" },
    { type: "address", name: "_systemAccount" },
    { type: "address", name: "_whiteoutResolver" },
  ],
  ListReader: [
    { type: "address", name: "_eas" },
    { type: "address", name: "_listEntryResolver" },
    { type: "bytes32", name: "_listSchemaUID" },
    { type: "bytes32", name: "_listEntrySchemaUID" },
  ],
} as const;
