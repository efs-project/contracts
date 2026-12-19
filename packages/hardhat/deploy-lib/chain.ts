// Per-chain EAS / SchemaRegistry / CreateX for the running network — the one place deploy code asks
// "which EAS is this chain's?". Sepolia and its forks get the canonical constants; Humanode gets the
// addresses its own prerequisites deploy recorded (deploy-lib/prerequisites.ts), checked on chain.

import { config, ethers, network } from "hardhat";
import { needsPrerequisites } from "./addresses";
import {
  ChainAddresses,
  PREREQUISITES_TASK,
  prerequisitesPath,
  readPrerequisites,
  resolveChainAddresses,
} from "./prerequisites";

const resolved = new Map<string, ChainAddresses>();

/// EAS, SchemaRegistry and CreateX for the network hardhat is connected to. Throws on a Humanode
/// chain id whose prerequisites are missing, incomplete, codeless or not bound to each other —
/// never returns a Sepolia address there.
export async function chainAddresses(): Promise<ChainAddresses> {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const key = `${network.name}:${chainId}`;
  const hit = resolved.get(key);
  if (hit) return hit;

  const file = prerequisitesPath(config.paths.root, network.name);
  const record = needsPrerequisites(chainId) ? readPrerequisites(file) : undefined;
  const addresses = resolveChainAddresses(chainId, record, file);
  if (addresses.source === "prerequisites") await assertPrerequisitesLive(addresses, file);
  resolved.set(key, addresses);
  return addresses;
}

async function assertPrerequisitesLive(a: ChainAddresses, file: string): Promise<void> {
  for (const [name, address] of Object.entries({ CreateX: a.createx, EAS: a.eas, SchemaRegistry: a.schemaRegistry })) {
    if ((await ethers.provider.getCode(address)) === "0x") {
      throw new Error(
        `[chain] ${file} records ${name} at ${address}, but that address has no code on network ` +
          `"${network.name}" (chainId ${a.chainId}). The record is stale (a restarted local chain?) — run ` +
          `\`yarn hardhat ${PREREQUISITES_TASK} --network ${network.name}\` again.`,
      );
    }
  }
  const eas = new ethers.Contract(a.eas, ["function getSchemaRegistry() view returns (address)"], ethers.provider);
  const bound: string = await eas.getSchemaRegistry();
  if (bound.toLowerCase() !== a.schemaRegistry.toLowerCase()) {
    throw new Error(`[chain] EAS ${a.eas} is bound to registry ${bound}, but ${file} records ${a.schemaRegistry}.`);
  }
}
