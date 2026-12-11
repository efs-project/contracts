import { task } from "hardhat/config";
import { PREREQUISITES_TASK, runPrerequisitesTask } from "../deploy-lib/prerequisites";

// Pre-step for chains that have no EAS, SchemaRegistry or CreateX (Humanode):
//
//   yarn hardhat deploy:chain-prereqs --network <network> [--createx-initcode <file>]
//
// Deploys the three with one ordinary transaction each, from pinned creation bytecode, and writes
// their addresses to deploy-state/<network>/prerequisites.json — the record every later deploy step
// reads (deploy-lib/chain.ts). Run it before `hardhat deploy`. Safe to run twice: whatever the record
// already holds is left alone. Refuses Sepolia, its forks, and every chain it does not know.
task(PREREQUISITES_TASK, "Deploy EAS, SchemaRegistry and CreateX on a chain that has none (Humanode)")
  .addOptionalParam(
    "createxInitcode",
    "File holding CreateX's creation bytecode as 0x hex (default deploy-state/createx-initcode.hex)",
  )
  .setAction(async (args: { createxInitcode?: string }, hre) => {
    const record = await runPrerequisitesTask(hre, args.createxInitcode);
    console.log(`[chain-prereqs] chainId ${record.chainId} (${hre.network.name}):`);
    console.log(`  SchemaRegistry ${record.schemaRegistry?.address}`);
    console.log(`  EAS            ${record.eas?.address}`);
    console.log(`  CreateX        ${record.createx?.address}`);
  });
