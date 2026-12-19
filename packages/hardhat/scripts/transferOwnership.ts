/**
 * Hand every EFS owner role from the deployer to a Safe, and do nothing else: no attestations, no
 * smoke writes, no upgrades. For a deployment that was left EOA-owned (a Humanode EOA ceremony).
 *
 *   EFS_TRANSFER_TO=<Safe> EFS_TRANSFER_EXPECT_THRESHOLD=<n> \
 *     yarn hardhat run scripts/transferOwnership.ts --network <net>      (dry run: sends nothing)
 *   ... EFS_TRANSFER_SEND=1 ...                                          (sends the transfers)
 *
 * Run it with the deployer's key: the contracts are found at the CREATE3 addresses keyed to the
 * signer, the same way the deploy placed them.
 *
 * transferOwnership is one step with no accept and no undo: once sent, only the Safe can move
 * ownership again. So it refuses
 *   - a target with no code (an EOA, or a typo);
 *   - a target that does not answer getOwners() and getThreshold() like a Safe;
 *   - a Safe whose threshold is not EFS_TRANSFER_EXPECT_THRESHOLD;
 *   - any owned contract whose owner is neither the signer nor the target.
 * It prints the Safe's owners, threshold and singleton, and every owner before and after.
 * A second run after a partial one sends only what is left.
 */
import { Contract, getAddress, isAddress, ZeroAddress } from "ethers";
import { ethers } from "hardhat";
import { getCreateX, predictProxyAddress, type Create3Name } from "../deploy-lib/create3";
import { SAFE_L2_SINGLETON_141, SAFE_SINGLETON_141 } from "../deploy-lib/safe";
import { RESOLVERS } from "../deploy-lib/schemas";

// bytes32(uint256(keccak256("eip1967.proxy.admin")) - 1)
const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const OWNABLE_ABI = ["function owner() view returns (address)", "function transferOwnership(address newOwner)"];
const SAFE_ABI = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function VERSION() view returns (string)",
];
// The three proxies whose contract is itself Ownable; every proxy also has an Ownable ProxyAdmin.
const OWNABLE_PROXIES = new Set<Create3Name>(["EFSIndexer", "MirrorResolver", "SystemAccount"]);

function fail(message: string): never {
  throw new Error(`[transfer-ownership] ${message}`);
}

async function main() {
  const [signer] = await ethers.getSigners();
  const me = getAddress(await signer.getAddress());
  const net = await ethers.provider.getNetwork();
  const send = process.env.EFS_TRANSFER_SEND === "1";
  console.log(`network ${net.name} (chain id ${net.chainId}); signer ${me}; ${send ? "SENDING" : "dry run"}`);

  // ── The target must be a live Safe with the threshold the operator expects ─────────────────
  const to = process.env.EFS_TRANSFER_TO ?? "";
  if (!isAddress(to) || getAddress(to) === ZeroAddress) fail(`EFS_TRANSFER_TO is not an address: "${to}"`);
  const target = getAddress(to);
  if (target === me) fail("EFS_TRANSFER_TO is the signer itself");
  const expectRaw = process.env.EFS_TRANSFER_EXPECT_THRESHOLD ?? "";
  if (!/^[1-9][0-9]*$/.test(expectRaw))
    fail(`EFS_TRANSFER_EXPECT_THRESHOLD must be a positive integer: "${expectRaw}"`);
  const expectThreshold = BigInt(expectRaw);

  if ((await ethers.provider.getCode(target)) === "0x") {
    fail(`${target} has no code: it is an EOA or a mistyped address. Refusing.`);
  }
  const safe = new Contract(target, SAFE_ABI, ethers.provider);
  let owners: string[];
  let threshold: bigint;
  try {
    owners = (await safe.getOwners()).map((o: string) => getAddress(o));
    threshold = await safe.getThreshold();
  } catch {
    fail(`${target} does not answer getOwners()/getThreshold(): not a Safe. Refusing.`);
  }
  const version: string = await safe.VERSION().catch(() => "unknown");
  const singleton = getAddress("0x" + (await ethers.provider.getStorage(target, 0)).slice(-40));
  const known =
    singleton === SAFE_SINGLETON_141
      ? "Safe 1.4.1"
      : singleton === SAFE_L2_SINGLETON_141
        ? "SafeL2 1.4.1"
        : "not 1.4.1";
  console.log(`\nTarget Safe ${target}`);
  console.log(`  version   ${version}`);
  console.log(`  singleton ${singleton} (${known})`);
  console.log(`  threshold ${threshold} of ${owners.length}`);
  owners.forEach((o, i) => console.log(`  owner ${i + 1}   ${o}`));
  if (owners.length === 0 || threshold === 0n) fail("the Safe has no owners or a zero threshold. Refusing.");
  if (threshold !== expectThreshold) {
    fail(`the Safe's threshold is ${threshold}, not EFS_TRANSFER_EXPECT_THRESHOLD=${expectThreshold}. Refusing.`);
  }

  // ── Every owned contract, found where the deploy put it ─────────────────────────────────────
  const createx = await getCreateX(signer);
  const owned: { label: string; address: string }[] = [];
  for (const name of [...RESOLVERS, "SystemAccount"] as Create3Name[]) {
    const { predicted: proxy } = await predictProxyAddress(createx, me, name);
    if ((await ethers.provider.getCode(proxy)) === "0x") {
      fail(`no ${name} proxy at ${proxy}: is this the deployer's key, on the deployed chain?`);
    }
    const admin = getAddress("0x" + (await ethers.provider.getStorage(proxy, EIP1967_ADMIN_SLOT)).slice(-40));
    owned.push({ label: `${name} ProxyAdmin`, address: admin });
    if (OWNABLE_PROXIES.has(name)) owned.push({ label: name, address: proxy });
  }
  if (owned.some(o => o.address === target)) fail("EFS_TRANSFER_TO is one of the EFS contracts. Refusing.");

  const ownerOf = async (address: string) =>
    getAddress(await new Contract(address, OWNABLE_ABI, ethers.provider).owner());
  const table = async (title: string) => {
    console.log(`\n${title}`);
    const rows: { label: string; address: string; owner: string }[] = [];
    for (const o of owned) {
      const owner = await ownerOf(o.address);
      const who = owner === me ? "signer" : owner === target ? "target Safe" : "SOMEONE ELSE";
      console.log(`  ${o.label.padEnd(28)} ${o.address}  owner ${owner} (${who})`);
      rows.push({ ...o, owner });
    }
    return rows;
  };

  const before = await table("Owners before");
  const strangers = before.filter(r => r.owner !== me && r.owner !== target);
  if (strangers.length > 0) fail(`${strangers.map(r => r.label).join(", ")} owned by someone else. Refusing.`);
  const pending = before.filter(r => r.owner === me);
  if (pending.length === 0) {
    console.log("\nEvery owner is already the target Safe. Nothing to send.");
    return;
  }
  if (!send) {
    console.log(`\nDry run: ${pending.length} transferOwnership call(s) would go to ${target}. Nothing sent.`);
    console.log("Set EFS_TRANSFER_SEND=1 to send them. There is no undo.");
    return;
  }

  // ── Send, then read every owner back ────────────────────────────────────────────────────────
  console.log(`\nSending ${pending.length} transferOwnership call(s) to ${target}...`);
  for (const r of pending) {
    const tx = await new Contract(r.address, OWNABLE_ABI, signer).transferOwnership(target);
    const receipt = await tx.wait();
    console.log(`  ${r.label.padEnd(28)} tx ${tx.hash} (status ${receipt?.status})`);
  }
  const after = await table("Owners after");
  const wrong = after.filter(r => r.owner !== target);
  if (wrong.length > 0) {
    console.error(`\n${wrong.length} contract(s) are not owned by the target: ${wrong.map(r => r.label).join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nAll ${after.length} owners are ${target}. The signer holds no EFS owner role.`);
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
