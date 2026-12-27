// Writes packages/nextjs/contracts/v1DeployBundle.json: the compiled v1 contracts the Explorer's
// "Deploy EFS v1 here" page deploys, and the code fingerprints its Networks page checks a deployment
// against (ADR-0072).
//
// For each contract: its creation bytecode, and a fingerprint of its runtime code with every
// immutable zeroed. A deployed contract's runtime code equals the compiled runtime code except at the
// immutables, which hold per-deployment values (the EAS address, a schema UID). Zeroing them on both
// sides lets the Explorer prove "this address runs exactly this v1 code" without knowing the values.
//
// Run after a compile: `yarn workspace @se-2/hardhat bundle:v1-deploy`. The test
// test/V1BrowserDeploy.test.ts fails while the committed file differs from a fresh run.

import * as fs from "fs";
import * as path from "path";
import { artifacts } from "hardhat";
import { keccak256 } from "ethers";

/// Bundle name → fully qualified artifact name. The bundle names are what the Explorer's engine uses.
export const V1_DEPLOY_CONTRACTS: Record<string, string> = {
  SchemaRegistry: "@ethereum-attestation-service/eas-contracts/contracts/SchemaRegistry.sol:SchemaRegistry",
  EAS: "@ethereum-attestation-service/eas-contracts/contracts/EAS.sol:EAS",
  TransparentUpgradeableProxy:
    "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol:TransparentUpgradeableProxy",
  ProxyAdmin: "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol:ProxyAdmin",
  EFSIndexer: "contracts/EFSIndexer.sol:EFSIndexer",
  EdgeResolver: "contracts/EdgeResolver.sol:EdgeResolver",
  MirrorResolver: "contracts/MirrorResolver.sol:MirrorResolver",
  ListResolver: "contracts/ListResolver.sol:ListResolver",
  ListEntryResolver: "contracts/ListEntryResolver.sol:ListEntryResolver",
  AliasResolver: "contracts/AliasResolver.sol:AliasResolver",
  WhiteoutResolver: "contracts/WhiteoutResolver.sol:WhiteoutResolver",
  SystemAccount: "contracts/SystemAccount.sol:SystemAccount",
  EFSFileView: "contracts/EFSFileView.sol:EFSFileView",
  EFSRouter: "contracts/EFSRouter.sol:EFSRouter",
  ListReader: "contracts/ListReader.sol:ListReader",
};

export const V1_DEPLOY_BUNDLE_PATH = path.join(__dirname, "../../nextjs/contracts/v1DeployBundle.json");

type ImmutableRange = { start: number; length: number };

export interface BundleEntry {
  bytecode: string;
  runtimeFingerprint: string;
  immutables: ImmutableRange[];
}

export interface V1DeployBundle {
  format: "efs-v1-deploy-bundle/1";
  solc: string;
  evmVersion: string;
  contracts: Record<string, BundleEntry>;
}

/// keccak256 of `runtime` (0x hex) with every immutable range zeroed.
export function maskedFingerprint(runtime: string, immutables: ImmutableRange[]): string {
  const bytes = Buffer.from(runtime.slice(2), "hex");
  for (const { start, length } of immutables) bytes.fill(0, start, start + length);
  return keccak256(bytes);
}

export async function buildV1DeployBundle(): Promise<V1DeployBundle> {
  const contracts: Record<string, BundleEntry> = {};
  let solc = "";
  let evmVersion = "";
  for (const [name, fq] of Object.entries(V1_DEPLOY_CONTRACTS)) {
    const artifact = await artifacts.readArtifact(fq);
    const info = await artifacts.getBuildInfo(fq);
    if (!info) throw new Error(`[v1-deploy-bundle] no build info for ${fq}; run \`hardhat compile\` first`);
    const [source, contractName] = [fq.slice(0, fq.lastIndexOf(":")), fq.slice(fq.lastIndexOf(":") + 1)];
    const evm = info.output.contracts[source][contractName].evm;
    if (Object.keys(artifact.linkReferences ?? {}).length > 0) {
      throw new Error(`[v1-deploy-bundle] ${name} needs library linking, which the bundle can't express`);
    }
    const immutables: ImmutableRange[] = Object.values(evm.deployedBytecode.immutableReferences ?? {})
      .flat()
      .map(r => ({ start: r.start, length: r.length }))
      .sort((a, b) => a.start - b.start);
    contracts[name] = {
      bytecode: artifact.bytecode,
      runtimeFingerprint: maskedFingerprint(artifact.deployedBytecode, immutables),
      immutables,
    };
    if (name === "EFSIndexer") {
      solc = info.solcLongVersion;
      evmVersion = info.input.settings.evmVersion ?? "";
    }
  }
  return { format: "efs-v1-deploy-bundle/1", solc, evmVersion, contracts };
}

export function serializeBundle(bundle: V1DeployBundle): string {
  return JSON.stringify(bundle, null, 1) + "\n";
}

async function main() {
  const bundle = await buildV1DeployBundle();
  fs.writeFileSync(V1_DEPLOY_BUNDLE_PATH, serializeBundle(bundle));
  const kb = Math.round(fs.statSync(V1_DEPLOY_BUNDLE_PATH).size / 1024);
  console.log(`Wrote ${path.relative(process.cwd(), V1_DEPLOY_BUNDLE_PATH)} (${kb} KiB, solc ${bundle.solc})`);
}

if (require.main === module) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
