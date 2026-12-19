import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import hre, { ethers } from "hardhat";
import { takeSnapshot, SnapshotRestorer } from "@nomicfoundation/hardhat-network-helpers";
import {
  CREATEX_ADDRESS,
  DEVNET_CHAIN_ID,
  EAS_ADDRESS,
  HUMANODE_MAINNET_CHAIN_ID,
  HUMANODE_TESTNET5_CHAIN_ID,
  LOCAL_FORK_CHAIN_ID,
  PREREQUISITE_SALT,
  SAFE_SINGLETON_FACTORY,
  SAFE_SINGLETON_FACTORY_CODEHASH,
  SAFE_SINGLETON_FACTORY_RUNTIME_CODE,
  SCHEMA_REGISTRY_ADDRESS,
  SEPOLIA_CHAIN_ID,
  isSupportedDeployChain,
} from "../deploy-lib/addresses";
import { chainAddresses } from "../deploy-lib/chain";
import {
  PrerequisitesRecord,
  defaultCreatexInitCodePath,
  deployPrerequisites,
  predictPrerequisites,
  readPrerequisites,
  resolveChainAddresses,
  runPrerequisitesTask,
} from "../deploy-lib/prerequisites";

// Per-chain deploy addresses and the Humanode prerequisites pre-step. Everything here runs on the
// bare in-process network (no fork, no RPC). The end-to-end path — prerequisites, then the whole EFS
// deploy on a Humanode chain id with a fixed base fee — is rehearsed against a local anvil
// (scripts/humanodeLocalChain.ts), not here: the in-process network's chain id is fixed per run.

const HUMANODE = [HUMANODE_MAINNET_CHAIN_ID, HUMANODE_TESTNET5_CHAIN_ID];
const RECORD_PATH = "deploy-state/x/prerequisites.json";

function goodRecord(chainId: number): PrerequisitesRecord {
  const p = predictPrerequisites();
  return {
    chainId,
    network: "x",
    factory: SAFE_SINGLETON_FACTORY,
    salt: PREREQUISITE_SALT,
    schemaRegistry: { address: p.schemaRegistry },
    eas: { address: p.eas },
    createx: { address: p.createx },
  };
}

describe("per-chain deploy addresses", function () {
  it("gives Sepolia and its two forks the canonical addresses", function () {
    for (const chainId of [SEPOLIA_CHAIN_ID, LOCAL_FORK_CHAIN_ID, DEVNET_CHAIN_ID]) {
      expect(resolveChainAddresses(chainId, undefined, RECORD_PATH)).to.deep.equal({
        chainId,
        createx: CREATEX_ADDRESS,
        eas: EAS_ADDRESS,
        schemaRegistry: SCHEMA_REGISTRY_ADDRESS,
        source: "canonical",
      });
      expect(isSupportedDeployChain(chainId)).to.equal(true);
    }
  });

  it("supports the two Humanode chain ids and no other chain", function () {
    for (const chainId of HUMANODE) expect(isSupportedDeployChain(chainId)).to.equal(true);
    for (const chainId of [1, 10, 8453, 5235, 14852]) expect(isSupportedDeployChain(chainId)).to.equal(false);
  });

  it("never hands a Humanode chain id a Sepolia address", function () {
    const canonical = [CREATEX_ADDRESS, EAS_ADDRESS, SCHEMA_REGISTRY_ADDRESS];
    for (const chainId of HUMANODE) {
      const a = resolveChainAddresses(chainId, goodRecord(chainId), RECORD_PATH);
      expect(a.source).to.equal("prerequisites");
      expect({ createx: a.createx, eas: a.eas, schemaRegistry: a.schemaRegistry }).to.deep.equal(
        predictPrerequisites(),
      );
      for (const address of [a.createx, a.eas, a.schemaRegistry]) expect(canonical).to.not.include(address);
    }
  });

  it("refuses a Humanode chain id with no record, naming the pre-step", function () {
    for (const chainId of HUMANODE) {
      expect(() => resolveChainAddresses(chainId, undefined, RECORD_PATH)).to.throw(/deploy:chain-prereqs/);
    }
  });

  it("refuses a record made for another chain", function () {
    expect(() =>
      resolveChainAddresses(HUMANODE_MAINNET_CHAIN_ID, goodRecord(HUMANODE_TESTNET5_CHAIN_ID), RECORD_PATH),
    ).to.throw(/is for chainId 14853/);
  });

  it("refuses a partial record", function () {
    for (const missing of ["schemaRegistry", "eas", "createx"] as const) {
      const record = goodRecord(HUMANODE_TESTNET5_CHAIN_ID);
      delete record[missing];
      expect(() => resolveChainAddresses(HUMANODE_TESTNET5_CHAIN_ID, record, RECORD_PATH)).to.throw(
        new RegExp(`has no ${missing} address`),
      );
    }
  });

  it("refuses a record that names an address the pre-step could not have produced", function () {
    for (const [name, address] of [
      ["eas", EAS_ADDRESS],
      ["schemaRegistry", SCHEMA_REGISTRY_ADDRESS],
      ["createx", CREATEX_ADDRESS],
    ] as const) {
      const record = goodRecord(HUMANODE_TESTNET5_CHAIN_ID);
      record[name] = { address };
      expect(() => resolveChainAddresses(HUMANODE_TESTNET5_CHAIN_ID, record, RECORD_PATH)).to.throw(
        /could not have produced/,
      );
    }
  });

  it("resolves the in-process network to the canonical addresses", async function () {
    const a = await chainAddresses();
    expect(a.source).to.equal("canonical");
    expect(a.eas).to.equal(EAS_ADDRESS);
  });
});

describe("chain prerequisites pre-step", function () {
  let snapshot: SnapshotRestorer;
  let dir: string;
  let recordPath: string;
  const quiet = () => undefined;

  before(async function () {
    snapshot = await takeSnapshot();
  });
  beforeEach(async function () {
    await snapshot.restore();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "efs-prereqs-"));
    recordPath = path.join(dir, "prerequisites.json");
    await ethers.provider.send("hardhat_setCode", [SAFE_SINGLETON_FACTORY, SAFE_SINGLETON_FACTORY_RUNTIME_CODE]);
  });
  afterEach(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  after(async function () {
    await snapshot.restore();
  });

  const notCreatex = () => {
    const file = path.join(dir, "not-createx.hex");
    fs.writeFileSync(file, "0x00");
    return file;
  };

  it("pins the factory's runtime code", function () {
    expect(ethers.keccak256(SAFE_SINGLETON_FACTORY_RUNTIME_CODE)).to.equal(SAFE_SINGLETON_FACTORY_CODEHASH);
  });

  it("is refused on a chain that already has the canonical contracts", async function () {
    await expect(runPrerequisitesTask(hre)).to.be.rejectedWith(/not a chain this task deploys to/);
  });

  it("refuses to run without the Safe singleton factory", async function () {
    await ethers.provider.send("hardhat_setCode", [SAFE_SINGLETON_FACTORY, "0x"]);
    await expect(
      deployPrerequisites(hre, { recordPath, createxInitCodePath: notCreatex(), log: quiet }),
    ).to.be.rejectedWith(/Safe singleton factory is not at/);
    expect(fs.existsSync(recordPath)).to.equal(false);
  });

  it("deploys SchemaRegistry and EAS at their factory addresses, and refuses unpinned CreateX code", async function () {
    await expect(
      deployPrerequisites(hre, { recordPath, createxInitCodePath: notCreatex(), log: quiet }),
    ).to.be.rejectedWith(/Refusing to deploy unpinned code/);

    const expected = predictPrerequisites();
    const record = readPrerequisites(recordPath)!;
    expect(record.schemaRegistry?.address).to.equal(expected.schemaRegistry);
    expect(record.eas?.address).to.equal(expected.eas);
    expect(record.createx).to.equal(undefined);
    expect(await ethers.provider.getCode(expected.schemaRegistry)).to.not.equal("0x");
    const eas = new ethers.Contract(
      expected.eas,
      ["function getSchemaRegistry() view returns (address)"],
      ethers.provider,
    );
    expect(await eas.getSchemaRegistry()).to.equal(expected.schemaRegistry);
    expect(await ethers.provider.getCode(expected.createx)).to.equal("0x");
  });

  it("deploys all three, then sends nothing on a second run", async function () {
    // CreateX's creation bytecode is not shipped with the repo; run this where the operator's copy is.
    const createxInitCodePath = defaultCreatexInitCodePath(hre.config.paths.root);
    if (!fs.existsSync(createxInitCodePath)) this.skip();

    const first = await deployPrerequisites(hre, { recordPath, createxInitCodePath, log: quiet });
    const expected = predictPrerequisites();
    expect(first.createx?.address).to.equal(expected.createx);
    for (const name of ["schemaRegistry", "eas", "createx"] as const) {
      expect(first[name]?.txHash, `${name} tx`).to.match(/^0x[0-9a-f]{64}$/);
    }
    const resolved = resolveChainAddresses(HUMANODE_TESTNET5_CHAIN_ID, { ...first, chainId: 14853 }, recordPath);
    expect(resolved.createx).to.equal(expected.createx);

    const [deployer] = await ethers.getSigners();
    const nonce = await deployer.getNonce();
    const second = await deployPrerequisites(hre, { recordPath, createxInitCodePath, log: quiet });
    expect(await deployer.getNonce(), "second run sends no transaction").to.equal(nonce);
    expect(second).to.deep.equal(first);

    // A lost record is rebuilt from the chain, again without a transaction.
    fs.rmSync(recordPath);
    const rebuilt = await deployPrerequisites(hre, { recordPath, createxInitCodePath, log: quiet });
    expect(await deployer.getNonce()).to.equal(nonce);
    expect(rebuilt.createx).to.deep.equal({ address: expected.createx });
  });
});
