// Chain prerequisites — EAS, SchemaRegistry and CreateX for a chain that has none of them.
//
// Sepolia and its forks carry all three at the canonical addresses (deploy-lib/addresses.ts).
// Humanode carries none, so the `deploy:chain-prereqs` task (tasks/deployChainPrereqs.ts) deploys
// them and writes their addresses to a per-network record. Every later deploy step reads that record
// through deploy-lib/chain.ts; no address is guessed or defaulted.
//
// Each is deployed with one transaction to the Safe singleton factory (CREATE2, one fixed salt), from
// pinned creation bytecode. Its address therefore depends only on (factory, salt, bytecode): it is
// the same on Humanode Testnet 5 and mainnet, and the same whoever sends the transaction.
//   SchemaRegistry, EAS — the Sepolia deployment records shipped in
//                         @ethereum-attestation-service/eas-contracts (the same code Sepolia runs).
//   CreateX             — a file the operator supplies; not in this repo or its dependencies.
// CreateX being at one address on both chains is what makes the EFS proxy addresses — and so the
// schema UIDs — match across them for the same deployer.
//
// This module must not import "hardhat": the task file loads it while the config is still loading.

import fs from "fs";
import path from "path";
import { AbiCoder, concat, getAddress, getCreate2Address, getCreateAddress, isAddress, keccak256 } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import {
  CREATEX_ADDRESS,
  CREATEX_INITCODE_HASH,
  EAS_ADDRESS,
  EAS_INITCODE_HASH,
  PREREQUISITE_SALT,
  SAFE_SINGLETON_FACTORY,
  SAFE_SINGLETON_FACTORY_CODEHASH,
  SCHEMA_REGISTRY_ADDRESS,
  SCHEMA_REGISTRY_INITCODE_HASH,
  needsPrerequisites,
} from "./addresses";

export const PREREQUISITES_TASK = "deploy:chain-prereqs";

const PREREQUISITE_NAMES = ["schemaRegistry", "eas", "createx"] as const;
export type PrerequisiteName = (typeof PREREQUISITE_NAMES)[number];

export interface PrerequisiteEntry {
  address: string;
  /// Absent when the contract was already on chain (an earlier run whose record was lost, or
  /// someone else's deployment of the same bytecode with the same salt — the same contract).
  txHash?: string;
  blockNumber?: number;
  gasUsed?: string;
}

export type PrerequisitesRecord = {
  chainId: number;
  network: string;
  factory: string;
  salt: string;
} & Partial<Record<PrerequisiteName, PrerequisiteEntry>>;

export interface ChainAddresses {
  chainId: number;
  createx: string;
  eas: string;
  schemaRegistry: string;
  /// "canonical" = the Sepolia constants; "prerequisites" = read from the prerequisites record.
  source: "canonical" | "prerequisites";
}

/// Where a network's prerequisites record lives. `deploy-state/` is the repo's place for deploy
/// hand-off files: no toolchain step cleans it and it is not committed.
export function prerequisitesPath(root: string, networkName: string): string {
  return path.join(root, "deploy-state", networkName, "prerequisites.json");
}

/// Default location of the operator-supplied CreateX creation bytecode (0x-prefixed hex).
export function defaultCreatexInitCodePath(root: string): string {
  return path.join(root, "deploy-state", "createx-initcode.hex");
}

export function readPrerequisites(file: string): PrerequisitesRecord | undefined {
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8")) as PrerequisitesRecord;
}

function writePrerequisites(file: string, record: PrerequisitesRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
}

/// The Sepolia deployment record eas-contracts ships for EAS / SchemaRegistry: the creation bytecode
/// Sepolia runs, and its ABI.
function easPackageRecord(name: "EAS" | "SchemaRegistry"): { bytecode: string; abi: unknown[] } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(`@ethereum-attestation-service/eas-contracts/deployments/sepolia/${name}.json`);
}

/// ABI of the EAS / SchemaRegistry the prerequisites task deploys.
export function prerequisiteAbi(name: "EAS" | "SchemaRegistry"): unknown[] {
  return easPackageRecord(name).abi;
}

function pinned(label: string, bytecode: string, expectedHash: string, source: string): string {
  const got = keccak256(bytecode);
  if (got !== expectedHash) {
    throw new Error(
      `[chain-prereqs] ${label} creation bytecode from ${source} has keccak256 ${got}, expected ` +
        `${expectedHash} (deploy-lib/addresses.ts). Refusing to deploy unpinned code.`,
    );
  }
  return bytecode;
}

function schemaRegistryInitCode(): string {
  return pinned(
    "SchemaRegistry",
    easPackageRecord("SchemaRegistry").bytecode,
    SCHEMA_REGISTRY_INITCODE_HASH,
    "eas-contracts",
  );
}

/// EAS creation bytecode ++ its one constructor argument, the registry address.
function easInitCode(registry: string): string {
  return concat([
    pinned("EAS", easPackageRecord("EAS").bytecode, EAS_INITCODE_HASH, "eas-contracts"),
    AbiCoder.defaultAbiCoder().encode(["address"], [registry]),
  ]);
}

function create2ViaFactory(initCodeHash: string): string {
  return getCreate2Address(SAFE_SINGLETON_FACTORY, PREREQUISITE_SALT, initCodeHash);
}

/// The addresses the three prerequisites get on ANY chain that has the Safe singleton factory.
/// Pure: needs no chain and no CreateX file (CreateX's address follows from its pinned hash).
export function predictPrerequisites(): Record<PrerequisiteName, string> {
  const schemaRegistry = create2ViaFactory(SCHEMA_REGISTRY_INITCODE_HASH);
  return {
    schemaRegistry,
    eas: create2ViaFactory(keccak256(easInitCode(schemaRegistry))),
    createx: create2ViaFactory(CREATEX_INITCODE_HASH),
  };
}

/// Pick EAS / SchemaRegistry / CreateX for a chain. Pure: the caller supplies the record.
///
/// - Humanode chain ids: all three MUST come from a complete record for the same chain id, and each
///   recorded address must be the one the pinned bytecode produces through the factory. A missing,
///   partial, mismatched or hand-edited record throws; nothing falls back to the Sepolia constants.
/// - Every other chain id: the Sepolia constants. They are right on Sepolia and its forks; on any
///   other chain deploy/00_efs_core.ts refuses to run, which is the behaviour this keeps.
export function resolveChainAddresses(
  chainId: number,
  record: PrerequisitesRecord | undefined,
  recordPath: string,
): ChainAddresses {
  if (!needsPrerequisites(chainId)) {
    return {
      chainId,
      createx: CREATEX_ADDRESS,
      eas: EAS_ADDRESS,
      schemaRegistry: SCHEMA_REGISTRY_ADDRESS,
      source: "canonical",
    };
  }

  const fix = `Run \`yarn hardhat ${PREREQUISITES_TASK} --network <network>\` first.`;
  if (!record) {
    throw new Error(
      `[chain] chainId ${chainId} has no EAS, SchemaRegistry or CreateX of its own and no prerequisites ` +
        `record exists at ${recordPath}. ${fix}`,
    );
  }
  if (record.chainId !== chainId) {
    throw new Error(
      `[chain] prerequisites record ${recordPath} is for chainId ${record.chainId}, but this network is ` +
        `chainId ${chainId}. Refusing to use another chain's addresses.`,
    );
  }
  const expected = predictPrerequisites();
  const picked = {} as Record<PrerequisiteName, string>;
  for (const name of PREREQUISITE_NAMES) {
    const address = record[name]?.address;
    if (!address || !isAddress(address)) {
      throw new Error(`[chain] prerequisites record ${recordPath} has no ${name} address. ${fix}`);
    }
    if (getAddress(address) !== expected[name]) {
      throw new Error(
        `[chain] prerequisites record ${recordPath} lists ${name} at ${address}, but the pinned bytecode ` +
          `deploys to ${expected[name]} through the Safe singleton factory. Refusing an address the ` +
          `prerequisites task could not have produced.`,
      );
    }
    picked[name] = expected[name];
  }
  return { chainId, ...picked, source: "prerequisites" };
}

// CreateX's CREATE3 proxy creation code hash (keccak256 of 0x67363d3d37363d34f03d5260086018f3).
const CREATE3_PROXY_INITCODE_HASH = "0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f";

/// The CREATE3 address a CreateX at `createx` derives for an (already guarded) salt.
export function create3Address(createx: string, salt: string): string {
  const proxy = getCreate2Address(createx, salt, CREATE3_PROXY_INITCODE_HASH);
  return getCreateAddress({ from: proxy, nonce: 1 });
}

/// Read + pin the operator-supplied CreateX creation bytecode.
export function loadCreatexInitCode(file: string): string {
  if (!fs.existsSync(file)) {
    throw new Error(
      `[chain-prereqs] CreateX creation bytecode not found at ${file}. It is not shipped with this ` +
        `repo. Save the input of CreateX's canonical deployment transaction there as 0x-prefixed hex, ` +
        `e.g. \`cast tx 0xd077954e1d3e26e0c8fd4c74a369e64f9fb90879dd6d3a62e515431eeb028748 input ` +
        `--rpc-url <a Sepolia RPC> > ${file}\`, or pass --createx-initcode <file>.`,
    );
  }
  const hex = fs.readFileSync(file, "utf8").trim();
  if (!/^0x([0-9a-fA-F]{2})+$/.test(hex)) {
    throw new Error(`[chain-prereqs] ${file} is not 0x-prefixed hex.`);
  }
  return pinned("CreateX", hex.toLowerCase(), CREATEX_INITCODE_HASH, file);
}

export interface DeployPrerequisitesOptions {
  /// Path of the record to write.
  recordPath: string;
  /// Path of the CreateX creation bytecode file.
  createxInitCodePath: string;
  log?: (line: string) => void;
}

/// Deploy whichever of SchemaRegistry, EAS and CreateX is not yet at its factory address — one
/// transaction to the Safe singleton factory each — and write the record after every step. Safe to
/// run twice: the chain is the source of truth, so a contract that already has code is recorded and
/// left alone (a second run sends nothing).
///
/// The chain gate is the caller's (`runPrerequisitesTask`); this function deploys wherever it runs.
export async function deployPrerequisites(
  hre: HardhatRuntimeEnvironment,
  opts: DeployPrerequisitesOptions,
): Promise<PrerequisitesRecord> {
  const { ethers } = hre;
  const log = opts.log ?? console.log;
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const [deployer] = await ethers.getSigners();

  const factoryCode = await ethers.provider.getCode(SAFE_SINGLETON_FACTORY);
  if (factoryCode === "0x" || keccak256(factoryCode) !== SAFE_SINGLETON_FACTORY_CODEHASH) {
    throw new Error(
      `[chain-prereqs] the Safe singleton factory is not at ${SAFE_SINGLETON_FACTORY} on this network ` +
        `(${factoryCode === "0x" ? "no code" : "different code"}). The prerequisites are deployed through ` +
        `it; a local rehearsal chain must be given its runtime code first (scripts/humanodeLocalChain.ts).`,
    );
  }

  const existing = readPrerequisites(opts.recordPath);
  if (existing && existing.chainId !== chainId) {
    throw new Error(
      `[chain-prereqs] ${opts.recordPath} is for chainId ${existing.chainId}; this network is chainId ` +
        `${chainId}. Move the stale record away before deploying.`,
    );
  }
  const record: PrerequisitesRecord = {
    ...existing,
    chainId,
    network: hre.network.name,
    factory: SAFE_SINGLETON_FACTORY,
    salt: PREREQUISITE_SALT,
  };
  const expected = predictPrerequisites();

  const ensure = async (name: PrerequisiteName, initCode: () => string): Promise<void> => {
    const address = expected[name];
    if ((await ethers.provider.getCode(address)) !== "0x") {
      // Keep the transaction details only if they are for this address and this chain instance.
      if (record[name]?.address !== address) record[name] = { address };
      writePrerequisites(opts.recordPath, record);
      log(`[chain-prereqs] ${name}: already deployed at ${address} — skipping`);
      return;
    }
    const tx = await deployer.sendTransaction({
      to: SAFE_SINGLETON_FACTORY,
      data: concat([PREREQUISITE_SALT, initCode()]),
    });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1 || (await ethers.provider.getCode(address)) === "0x") {
      throw new Error(`[chain-prereqs] ${name}: transaction ${tx.hash} left no code at ${address}`);
    }
    record[name] = {
      address,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
    };
    writePrerequisites(opts.recordPath, record);
    log(`[chain-prereqs] ${name}: deployed at ${address} (gas ${receipt.gasUsed}, tx ${tx.hash})`);
  };

  // SchemaRegistry first: EAS takes it as its only constructor argument.
  await ensure("schemaRegistry", schemaRegistryInitCode);
  await ensure("eas", () => easInitCode(expected.schemaRegistry));
  await ensure("createx", () => loadCreatexInitCode(opts.createxInitCodePath));

  // Read-back: EAS is bound to this registry, and the factory derives CREATE3 addresses the way
  // CreateX does for its own address (its `_SELF` immutable is set by the constructor).
  const eas = new ethers.Contract(
    expected.eas,
    ["function getSchemaRegistry() view returns (address)"],
    ethers.provider,
  );
  const boundRegistry: string = await eas.getSchemaRegistry();
  if (getAddress(boundRegistry) !== expected.schemaRegistry) {
    throw new Error(
      `[chain-prereqs] EAS ${expected.eas} is bound to registry ${boundRegistry}, not ${expected.schemaRegistry}`,
    );
  }
  const createx = new ethers.Contract(
    expected.createx,
    ["function computeCreate3Address(bytes32 salt) view returns (address)"],
    ethers.provider,
  );
  const probeSalt = keccak256("0x6566732d70726572657173"); // "efs-prereqs"
  const derived: string = await createx.computeCreate3Address(probeSalt);
  if (getAddress(derived) !== create3Address(expected.createx, probeSalt)) {
    throw new Error(`[chain-prereqs] ${expected.createx} does not derive CREATE3 addresses as CreateX does`);
  }

  log(`[chain-prereqs] record: ${opts.recordPath}`);
  return record;
}

/// The `deploy:chain-prereqs` task body: refuse chains that must not get their own copies, then deploy.
export async function runPrerequisitesTask(
  hre: HardhatRuntimeEnvironment,
  createxInitCodePath?: string,
): Promise<PrerequisitesRecord> {
  const chainId = Number((await hre.ethers.provider.getNetwork()).chainId);
  if (!needsPrerequisites(chainId)) {
    throw new Error(
      `[chain-prereqs] chainId ${chainId} is not a chain this task deploys to. Sepolia and its forks ` +
        `already have EAS, SchemaRegistry and CreateX at the canonical addresses; any other chain must be ` +
        `added to PREREQUISITE_CHAIN_IDS in deploy-lib/addresses.ts first.`,
    );
  }
  const root = hre.config.paths.root;
  return deployPrerequisites(hre, {
    recordPath: prerequisitesPath(root, hre.network.name),
    createxInitCodePath: createxInitCodePath ?? defaultCreatexInitCodePath(root),
  });
}
