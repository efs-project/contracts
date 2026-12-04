import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { EXPECTED_EFS_SAFE, isSupportedDeployChain, needsPrerequisites } from "../deploy-lib/addresses";
import { chainAddresses } from "../deploy-lib/chain";
import { eoaCeremonyAcknowledged, orchestrate, OrchestrationResult, RunMode } from "../deploy-lib/orchestrate";
import { prerequisiteAbi } from "../deploy-lib/prerequisites";
import { orchestrateViaSafe } from "../deploy-lib/orchestrateSafe";
import { SAFE_PROXY_FACTORY_141, deployTestSafe } from "../deploy-lib/safe";
import { oneOfEnvOr } from "../env";

const EFS_DEPLOY_MODES = ["full", "until-freeze-gate", "after-freeze-gate"] as const;

// EFS orchestrated CREATE3 deploy (Phase D core) — the single source of truth for standing up the
// upgradeable EFS system per docs/DEPLOYMENT.md §3. Replaces the nonce-prediction + TestERC1967Proxy
// path that lived across 01_indexer/04_sortoverlay/05_mirrors/09_lists (those registration paths are
// now neutralized; see the AGENT-NOTE at the top of each).
//
// Modes (env EFS_DEPLOY_MODE, default "full"):
//   full              — deploy + verify + wire + register-last + transfer-to-Safe + per-schema smoke
//   until-freeze-gate — deploy + verify + wire, then STOP before any schema is registered (the human
//                       reviews + signs docs/SEPOLIA_FREEZE_TABLE.md). For the real Sepolia run.
//   after-freeze-gate — re-predict (idempotent) then register + transfer-to-Safe + smoke.
//
// Runs only where the CreateX factory is present (Sepolia, mainnet, or the pinned Sepolia fork). On a
// vanilla hardhat node with no fork it skips gracefully (ADR-0028 graceful degradation) so plain
// `yarn deploy` against a bare node doesn't fail.
//
// Humanode (chain ids 5234 / 14853) has no EAS, SchemaRegistry or CreateX of its own. There the three
// come from the `deploy:chain-prereqs` record (deploy-lib/chain.ts); without a valid record this
// script throws instead of skipping, and it never falls back to the Sepolia addresses.
const deployEfsCore: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const runMode = oneOfEnvOr("EFS_DEPLOY_MODE", "full", EFS_DEPLOY_MODES) as RunMode;
  const viaSafe = process.env.EFS_DEPLOY_VIA_SAFE === "1" || process.env.EFS_DEPLOY_VIA_SAFE === "true";
  if (viaSafe && runMode !== "full") {
    throw new Error(
      `[efs-core] EFS_DEPLOY_MODE=${runMode} only applies to the EOA deploy path. ` +
        `The Safe-native path is phase-aware; unset EFS_DEPLOY_MODE or disable EFS_DEPLOY_VIA_SAFE.`,
    );
  }

  const { deployer } = await hre.getNamedAccounts();
  const signer = await hre.ethers.getSigner(deployer);

  // Throws on a Humanode chain id whose prerequisites record is missing or does not check out.
  const chain = await chainAddresses();
  const createxCode = await hre.ethers.provider.getCode(chain.createx);
  if (createxCode === "0x") {
    console.log(
      `[efs-core] CreateX not present at ${chain.createx} on this network — skipping orchestrated ` +
        `deploy (run against a Sepolia fork: MAINNET_FORKING_ENABLED=true, or real Sepolia).`,
    );
    return;
  }

  // FIX (PR #24 P2): the EAS / SchemaRegistry constants in deploy-lib/addresses.ts are Sepolia-only
  // (also live on the pinned Sepolia fork). Deploying on any other chain — notably mainnet — would
  // initialize resolvers against the wrong EAS and drive register/reads through Sepolia constants,
  // producing resolvers mainnet EAS can't call. Until verified per-chain constants are wired, hard-fail
  // anything but Sepolia (11155111) and its local fork (31337). This is the "reject non-Sepolia until
  // mainnet constants are wired" guard — the deploy is mainnet-forward, not mainnet-now.
  // 26001993 is the EFS devnet (ADR-0062) — also a *pinned Sepolia fork*, so the Sepolia EAS /
  // SchemaRegistry constants in deploy-lib/addresses.ts are correct there too (the fork carries
  // the same EAS at the same address). It's allowed for the same reason 31337 is; both are forks.
  //
  // Humanode (5234 mainnet, 14853 Testnet 5) is accepted too, on different terms: its EAS,
  // SchemaRegistry and CreateX are the ones `deploy:chain-prereqs` deployed and recorded, which
  // chainAddresses() above has already checked on chain. Every other chain id is still refused.
  const chainId = chain.chainId;
  if (!isSupportedDeployChain(chainId)) {
    throw new Error(
      `[efs-core] EFS deploy is configured for Sepolia (11155111), its local fork (31337), the ` +
        `devnet fork (26001993), and Humanode (5234 / 14853, after deploy:chain-prereqs) only; chainId ` +
        `${chainId} is unsupported. Wire verified EAS/SchemaRegistry constants in ` +
        `deploy-lib/addresses.ts (select by chainId) before deploying to another chain.`,
    );
  }
  console.log(
    `[efs-core] chainId ${chainId} (${chain.source} addresses): EAS ${chain.eas}, SchemaRegistry ` +
      `${chain.schemaRegistry}, CreateX ${chain.createx}`,
  );
  if (viaSafe && needsPrerequisites(chainId)) {
    // The Safe-native path is built on the Sepolia constants and the Safe 1.4.1 singletons, neither
    // of which exists on Humanode. Fail before it can plan anything against them.
    throw new Error(
      `[efs-core] EFS_DEPLOY_VIA_SAFE is not supported on chainId ${chainId}: the chain has no Safe ` +
        `1.4.1 contracts and the Safe-native plan uses the Sepolia EAS/SchemaRegistry addresses. Use the ` +
        `EOA path (EFS_EOA_CEREMONY=1).`,
    );
  }
  if (needsPrerequisites(chainId) && runMode !== "until-freeze-gate" && !eoaCeremonyAcknowledged()) {
    // The register step would refuse anyway (deploy-lib/orchestrate.ts), but only after the proxies
    // are deployed and paid for. Say no before the first transaction instead.
    throw new Error(
      `[efs-core] chainId ${chainId} has no Safe contracts, so this deploy would register the schemas and ` +
        `bootstrap from the deployer EOA, and leave the deployer as owner unless EFS_SAFE_ADDRESS is set. ` +
        `Set EFS_EOA_CEREMONY=1 to accept that (see the register gate in deploy-lib/orchestrate.ts), or ` +
        `run EFS_DEPLOY_MODE=until-freeze-gate to stop before any schema is registered.`,
    );
  }

  // Safe-native path (docs/DEPLOYMENT.md §1/§3, ADR-0048/0053): deploy the whole system FROM the
  // EFS.eth Safe (the team multisig) as two owner-signed MultiSend batches, BORN owned by the Safe (no
  // ownership-transfer phase — no hot key ever holds the nascent system). The CREATE3 addresses become
  // Safe-keyed (the Safe is the CreateX caller). The EOA path below stays intact as the simpler
  // fallback. Toggle with EFS_DEPLOY_VIA_SAFE=1 + EFS_SAFE_ADDRESS=<Safe>.
  let result: OrchestrationResult;
  if (viaSafe) {
    const onFork = (await hre.ethers.provider.getCode(SAFE_PROXY_FACTORY_141)) !== "0x";
    const isLocalNetwork = hre.network.name === "hardhat" || hre.network.name === "localhost";
    // FIX A (PR #24 P2): the deciding axis is which Safe we hold owner signatures for — NOT whether
    // we're on a fork. SELF-EXECUTION is valid ONLY against the auto-deployed 1-of-1 test Safe (its
    // single owner IS a local signer). For ANY supplied real EFS_SAFE_ADDRESS, the gas-paying deployer
    // is just an EOA, NOT a Safe owner — even on the fork. Self-signing + execTransaction would
    // fabricate invalid signatures and revert Batch 1 (the bug this fix closes). So:
    //
    //   no EFS_SAFE_ADDRESS  → auto-deploy a 1-of-1 test Safe (fork only) → `execute` (self-sign).
    //   real EFS_SAFE_ADDRESS → `propose` REGARDLESS of network (fork or real): build the MultiSend
    //                           batches + emit safe-batches.json + a ceremony summary against the real
    //                           Safe-keyed addresses, and DO NOT call execTransaction. On a fork this is
    //                           the useful pre-flight (it shows the REAL Safe-keyed predicted addresses /
    //                           freeze-table values, no revert); on a real network the operator
    //                           proposes/signs/executes each batch in Safe{Wallet} (DEPLOYMENT.md §4).
    const signers = await hre.ethers.getSigners();
    const owner = signers[1] ?? signers[0];
    const isForkRehearsal = isLocalNetwork && chainId === 31337;
    let safe = process.env.EFS_SAFE_ADDRESS;
    let mode: "execute" | "propose";
    let owners = [owner];
    if (!safe) {
      if (!(isForkRehearsal && onFork)) {
        throw new Error(
          "[efs-core] EFS_DEPLOY_VIA_SAFE=1 requires EFS_SAFE_ADDRESS on a real network. " +
            "On the hardhat fork, a 1-of-1 test Safe is deployed automatically.",
        );
      }
      safe = await deployTestSafe(signer, [await owner.getAddress()], 1);
      console.log(`[efs-core] Safe-native rehearsal — deployed 1-of-1 test Safe ${safe}`);
      mode = "execute"; // auto test-Safe: its single owner is a local signer (real signatures).
    } else {
      // A supplied real EFS_SAFE_ADDRESS is ALWAYS build/propose. The local signer cannot be assumed to
      // own it, and EFS deliberately has NO raw-private-keys-in-env self-execute path (a footgun the
      // project avoids). The operator proposes/signs/executes each batch in Safe{Wallet} (DEPLOYMENT.md
      // §4). Only the auto-deployed 1-of-1 test Safe (above) ever self-executes.
      //
      // PR #24 50yr-review (M-4): the Safe is the CreateX caller, so it is mixed into every CREATE3 salt
      // and keys the realized proxy addresses AND all 9 schema UIDs. A typo to a different *valid* Safe
      // passes every shape check yet silently keys the entire permanent deploy wrong. On a real network,
      // require the supplied Safe to be the canonical EFS.eth Safe (a deliberate constant, not whatever
      // env happens to hold). Skipped on the fork rehearsal (isForkRehearsal) where any address is fine.
      if (
        !isForkRehearsal &&
        safe.toLowerCase() !== EXPECTED_EFS_SAFE.toLowerCase() &&
        process.env.EFS_SAFE_EXPECTED_OVERRIDE !== "1"
      ) {
        throw new Error(
          `[efs-core] EFS_SAFE_ADDRESS ${safe} != the canonical EFS.eth Safe ${EXPECTED_EFS_SAFE} ` +
            `(deploy-lib/addresses.ts). The Safe keys every CREATE3 address + schema UID, so a wrong Safe ` +
            `silently produces a wrong permanent deploy. If the Safe legitimately changed, update ` +
            `EXPECTED_EFS_SAFE in the same PR that re-signs the freeze table; for a one-off testnet Safe, ` +
            `set EFS_SAFE_EXPECTED_OVERRIDE=1.`,
        );
      }
      mode = "propose";
      owners = []; // no owner signatures used in propose mode
    }
    console.log(
      `[efs-core] Safe-native CREATE3 deploy — safe=${safe}, deployer=${deployer}, mode=${mode} (born Safe-owned)`,
    );
    // Durable artifact location (HARDENING, this PR): the Safe hand-off artifact lives under
    // `deploy-state/` — NOT `deployments/`, which hardhat-deploy manages and which a `clean`/wipe can
    // silently remove (the failure that forced a full impl re-deploy to regenerate it). `deploy-state/`
    // is a dedicated dir no toolchain step auto-cleans. The absolute path is logged loudly so the
    // operator always knows where to find the file to import into Safe{Wallet}.
    const proposeArtifactPath = `${hre.config.paths.root}/deploy-state/${hre.network.name}/safe-batches.json`;
    const safeResult = await orchestrateViaSafe(signer, safe, owners, { mode, proposeArtifactPath });
    if (safeResult.mode === "propose") {
      // Built + emitted the propose artifact; the operator executes the batches in Safe{Wallet}. Save
      // the precomputed Safe-keyed proxies as named deployments (their addresses are deterministic and
      // known pre-execution) so downstream tooling resolves them, then exit cleanly — nothing is
      // self-executed on a real network. We do NOT run the post-deploy on-chain assertions (no proxy
      // is deployed yet) nor the per-schema summary.
      console.log("[efs-core] Safe-native build/propose complete — see safe-batches.json. Exiting (no txs sent).");
      const proposeSaveAs: Record<string, string> = {
        Indexer: "EFSIndexer",
        EdgeResolver: "EdgeResolver",
        MirrorResolver: "MirrorResolver",
        ListResolver: "ListResolver",
        ListEntryResolver: "ListEntryResolver",
        AliasResolver: "AliasResolver",
        WhiteoutResolver: "WhiteoutResolver",
      };
      for (const [name, resolver] of Object.entries(proposeSaveAs)) {
        const artifact = await hre.deployments.getArtifact(resolver);
        await hre.deployments.save(name, {
          address: (safeResult.proxies as Record<string, string>)[resolver],
          abi: artifact.abi,
        });
      }
      const saArtifact = await hre.deployments.getArtifact("SystemAccount");
      await hre.deployments.save("SystemAccount", { address: safeResult.systemAccount, abi: saArtifact.abi });
      return;
    }
    result = safeResult;
  } else {
    console.log(`[efs-core] orchestrated CREATE3 deploy — mode=${runMode}, deployer=${deployer}`);
    result = await orchestrate(signer, runMode);
  }

  // Save the CREATE3 proxies as hardhat-deploy named deployments so the legacy downstream consumer
  // scripts (02/03/06/07/08, rebind deferred to D2) and external tooling can resolve them by name.
  // hardhat-deploy keys EFSIndexer as "Indexer" historically; preserve that alias.
  const saveAs: Record<string, string> = {
    Indexer: "EFSIndexer",
    EdgeResolver: "EdgeResolver",
    MirrorResolver: "MirrorResolver",
    ListResolver: "ListResolver",
    ListEntryResolver: "ListEntryResolver",
    AliasResolver: "AliasResolver",
    WhiteoutResolver: "WhiteoutResolver",
  };
  for (const [name, resolver] of Object.entries(saveAs)) {
    const artifact = await hre.deployments.getArtifact(resolver);
    await hre.deployments.save(name, {
      address: (result.proxies as Record<string, string>)[resolver],
      abi: artifact.abi,
    });
  }

  // SystemAccount (ADR-0053): save as a named deployment too. NOT a resolver (in no schema UID),
  // but a deterministic CREATE3 proxy whose address is Etched at first canonical write — downstream
  // tooling + the views resolve it by name.
  {
    const artifact = await hre.deployments.getArtifact("SystemAccount");
    await hre.deployments.save("SystemAccount", { address: result.systemAccount, abi: artifact.abi });
  }

  // On a chain whose EAS + SchemaRegistry are its own (Humanode), save them as named deployments
  // too, so the generated contracts file carries this chain's addresses for them. The Explorer's
  // hand-written external-contracts map only knows the Sepolia addresses.
  if (chain.source === "prerequisites") {
    await hre.deployments.save("EAS", { address: chain.eas, abi: prerequisiteAbi("EAS") });
    await hre.deployments.save("SchemaRegistry", {
      address: chain.schemaRegistry,
      abi: prerequisiteAbi("SchemaRegistry"),
    });
  }

  console.log("[efs-core] summary:");
  console.log("  proxies:", result.proxies);
  console.log("  systemAccount:", result.systemAccount);
  console.log("  registered:", result.registered, "ownershipTransferred:", result.ownershipTransferred);
  if (result.registered) {
    if (result.safe !== hre.ethers.ZeroAddress) console.log("  safe:", result.safe);
    else console.log("  owner: the deployer EOA", deployer, "(no Safe on this chain; nothing transferred)");
  }
};

export default deployEfsCore;
deployEfsCore.tags = ["EFSCore"];
// Run before the legacy/downstream scripts. The downstream consumer scripts (02/03/06/07/08) still
// bind via getContract("Indexer") etc. — rebinding them to the CREATE3 proxies is deferred to D2.
deployEfsCore.runAtTheEnd = false;
