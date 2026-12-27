/**
 * Proof that a deployment holds nothing its code doesn't show (ADR-0072).
 *
 * Matching runtime code proves less than it seems: whoever deploys picks the init code, and init
 * code can write any storage (a hidden SystemAccount module, say) or return the bundled runtime with
 * different immutables (a hidden proxy admin). An owner can also do things and undo them before
 * renouncing, such as upgrading to a contract that writes storage and then upgrading back.
 *
 * A browser deploy comes from a fresh key, so its whole history is the list of transactions that
 * key sent. The record carries that list. This check proves it is complete (the key's nonce equals
 * its length) and that every entry is one the deploy makes:
 *  - a creation whose input is exactly the bundled creation code plus the planned arguments, at
 *    the planned nonce, creating the planned address;
 *  - one of the deploy's own calls with the planned calldata, including retries;
 *  - with demo content, an attestation through EAS (`attest` / `multiAttest`), which is how the
 *    demo files are written (not decoded: what the deployer publishes is theirs, as with any lens);
 *  - with demo content, after every planned creation: a storage chunk holding exactly one demo
 *    file (its sha256 is pinned in demo.ts; the init code only returns 0x00 plus those bytes), and
 *    a chunk manager made from the fixed MockChunkedFile code over one such chunk. That contract
 *    writes only its own chunk list, in its constructor, and its runtime code has no SSTORE, call,
 *    create or self-destruct, so the list can never change;
 *  - a plain transfer with no data (the refund).
 * Anything else, or one missing entry, leaves the deployment unproven. So does reusing an EAS that
 * was already on the chain: its creation isn't in this key's history, so whatever its init code
 * wrote can't be ruled out, however well its runtime code matches.
 */
import { MOCK_CHUNKED_FILE_ABI, MOCK_CHUNKED_FILE_BYTECODE } from "../efs/sstore2";
import { indexerAbi, mirrorResolverAbi, ownableAbi, schemaRegistryAbi, systemAccountAbi } from "./abis";
import type { V1DeployBundle } from "./bundle";
import { DEMO_SHA256 } from "./demo";
import { ownerRoles } from "./engine";
import { type Address, type DeployPlan, type Hex, ZERO_ADDRESS, ZERO_HASH, buildDeployPlan } from "./plan";
import type { V1DeploymentRecord } from "./record";
import { BOOTSTRAP_SCAFFOLDING, SCHEMAS } from "./schemas";
import {
  type PublicClient,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  sha256,
  toFunctionSelector,
} from "viem";

/** The SSTORE2 chunk init code uploadOnchainFile sends: PUSH2 size, copy 0x00 + data, return it. */
const CHUNK_INIT = /^0x61([0-9a-f]{4})80600a3d393df300([0-9a-f]*)$/;

/** A demo file's storage chunk: the bytes it holds, if the init code is exactly that. */
function demoChunk(input: Hex): boolean {
  const m = CHUNK_INIT.exec(input.toLowerCase());
  if (!m || m[2].length % 2 !== 0) return false;
  if (parseInt(m[1], 16) !== m[2].length / 2 + 1) return false;
  return DEMO_SHA256.has(sha256(`0x${m[2]}`));
}

function chunkManagerFor(chunk: Address): Hex {
  return encodeDeployData({
    abi: MOCK_CHUNKED_FILE_ABI,
    bytecode: MOCK_CHUNKED_FILE_BYTECODE as Hex,
    args: [[chunk]],
  }).toLowerCase() as Hex;
}

const EAS_WRITE_SELECTORS = new Set([
  toFunctionSelector(
    "function attest((bytes32 schema, (address recipient, uint64 expirationTime, bool revocable, bytes32 refUID, bytes data, uint256 value) data))",
  ),
  toFunctionSelector(
    "function multiAttest((bytes32 schema, (address recipient, uint64 expirationTime, bool revocable, bytes32 refUID, bytes data, uint256 value)[] data)[])",
  ),
]);

/** Rebuild the plan a record came from. Throws if the record's addresses aren't that plan's. */
export function planForRecord(bundle: V1DeployBundle, record: V1DeploymentRecord): DeployPlan {
  const ownRegistry = getContractAddress({ from: record.deployer, nonce: 0n });
  const ownEas = getContractAddress({ from: record.deployer, nonce: 1n });
  const deploysEas = getAddress(record.eas) === ownEas && getAddress(record.schemaRegistry) === ownRegistry;
  const plan = buildDeployPlan({
    bundle,
    chainId: record.chainId,
    deployer: record.deployer,
    startNonce: 0,
    existingEas: deploysEas ? undefined : { eas: record.eas, schemaRegistry: record.schemaRegistry },
  });
  const c = record.contracts;
  const expected: [string, Address, Address][] = [
    ["Indexer", c.Indexer, plan.proxies.EFSIndexer],
    ["EdgeResolver", c.EdgeResolver, plan.proxies.EdgeResolver],
    ["MirrorResolver", c.MirrorResolver, plan.proxies.MirrorResolver],
    ["ListResolver", c.ListResolver, plan.proxies.ListResolver],
    ["ListEntryResolver", c.ListEntryResolver, plan.proxies.ListEntryResolver],
    ["AliasResolver", c.AliasResolver, plan.proxies.AliasResolver],
    ["WhiteoutResolver", c.WhiteoutResolver, plan.proxies.WhiteoutResolver],
    ["SystemAccount", c.SystemAccount, plan.proxies.SystemAccount],
    ["EFSFileView", c.EFSFileView, plan.views.EFSFileView],
    ["EFSRouter", c.EFSRouter, plan.views.EFSRouter],
    ["ListReader", c.ListReader, plan.views.ListReader],
  ];
  for (const [name, got, want] of expected) {
    if (getAddress(got) !== getAddress(want)) {
      throw new Error(`${name} is at ${got}, not where a deploy from ${record.deployer} puts it (${want}).`);
    }
  }
  return plan;
}

/** Every call the deploy makes, with its exact calldata, as `to:data` keys. */
function allowedCalls(plan: DeployPlan, transportsUID: Hex): Set<string> {
  const p = plan.proxies;
  const u = plan.schemaUIDs;
  const calls = new Set<string>();
  const add = (_label: string, to: Address, data: Hex) => calls.add(`${getAddress(to)}:${data.toLowerCase()}`);
  add(
    "wire",
    p.EFSIndexer,
    encodeFunctionData({
      abi: indexerAbi,
      functionName: "wireContracts",
      args: [p.EdgeResolver, u.PIN, u.TAG, ZERO_ADDRESS, ZERO_HASH, p.MirrorResolver, u.MIRROR, plan.schemaRegistry],
    }),
  );
  for (const s of SCHEMAS) {
    add(
      `register ${s.name}`,
      plan.schemaRegistry,
      encodeFunctionData({
        abi: schemaRegistryAbi,
        functionName: "register",
        args: [s.fieldString, p[s.resolver], s.revocable],
      }),
    );
  }
  add(
    "bootstrap",
    p.SystemAccount,
    encodeFunctionData({
      abi: systemAccountAbi,
      functionName: "bootstrap",
      args: [
        p.EFSIndexer,
        u.ANCHOR,
        BOOTSTRAP_SCAFFOLDING.map(a => ({
          name: a.name,
          parentIndex: BigInt(a.parentIndex),
          anchorSchemaToRegister: ZERO_HASH,
        })),
      ],
    }),
  );
  add(
    "transports",
    p.MirrorResolver,
    encodeFunctionData({ abi: mirrorResolverAbi, functionName: "setTransportsAnchor", args: [transportsUID] }),
  );
  add("seal", p.SystemAccount, encodeFunctionData({ abi: systemAccountAbi, functionName: "seal" }));
  add("sealModules", p.SystemAccount, encodeFunctionData({ abi: systemAccountAbi, functionName: "sealModules" }));
  for (const r of ownerRoles(plan)) {
    add(`renounce ${r.label}`, r.address, encodeFunctionData({ abi: ownableAbi, functionName: "renounceOwnership" }));
  }
  return calls;
}

export interface ProvenanceResult {
  proven: boolean;
  problems: string[];
}

export async function checkProvenance(
  client: PublicClient,
  bundle: V1DeployBundle,
  record: V1DeploymentRecord,
  transportsUID: Hex,
): Promise<ProvenanceResult> {
  const problems: string[] = [];
  const txs = record.txs ?? [];
  if (txs.length === 0) return { proven: false, problems: ["The record lists no deploy transactions to prove."] };
  let plan: DeployPlan;
  try {
    plan = planForRecord(bundle, record);
  } catch (e) {
    return { proven: false, problems: [(e as Error).message] };
  }
  const nonce = await client.getTransactionCount({ address: record.deployer });
  if (nonce !== txs.length) {
    problems.push(`The deploy key sent ${nonce} transactions, but the record lists ${txs.length}.`);
  }
  const calls = allowedCalls(plan, transportsUID);
  let creation = 0;
  // Demo storage chunks this key made, each usable by one manager.
  const chunks = new Set<string>();
  for (let i = 0; i < txs.length && problems.length === 0; i++) {
    const tx = await client.getTransaction({ hash: txs[i] }).catch(() => undefined);
    if (!tx) {
      problems.push(`Transaction ${txs[i]} can't be found.`);
      break;
    }
    // A pending or dropped transaction an RPC still remembers proves nothing.
    if (tx.blockNumber == null || tx.blockHash == null) {
      problems.push(`Transaction ${i} (${txs[i]}) isn't mined.`);
      break;
    }
    if (getAddress(tx.from) !== getAddress(record.deployer) || tx.nonce !== i) {
      problems.push(`Transaction ${i} (${txs[i]}) isn't the deploy key's transaction at nonce ${i}.`);
      break;
    }
    if (!tx.to && creation === plan.creations.length && record.demoContent) {
      const input = tx.input.toLowerCase() as Hex;
      const receipt = await client.getTransactionReceipt({ hash: txs[i] });
      const made =
        receipt.status === "success" && receipt.contractAddress ? getAddress(receipt.contractAddress) : undefined;
      if (demoChunk(input)) {
        if (made) chunks.add(made);
        continue;
      }
      const chunk = [...chunks].find(c => chunkManagerFor(c as Address) === input);
      if (chunk) {
        chunks.delete(chunk);
        continue;
      }
      problems.push(`Transaction ${i} creates a contract that is neither planned nor a demo file's storage.`);
      break;
    }
    if (!tx.to) {
      const want = plan.creations[creation];
      if (!want || want.nonce !== i || tx.input.toLowerCase() !== want.data.toLowerCase()) {
        problems.push(
          `Transaction ${i} creates a contract with code other than the bundled ${want?.contract ?? "plan"}.`,
        );
        break;
      }
      const receipt = await client.getTransactionReceipt({ hash: txs[i] });
      if (!receipt.contractAddress || getAddress(receipt.contractAddress) !== getAddress(want.address)) {
        problems.push(`Transaction ${i} didn't create ${want.address}.`);
        break;
      }
      creation++;
      continue;
    }
    if (tx.input === "0x") continue; // a plain transfer (the refund)
    const key = `${getAddress(tx.to)}:${tx.input.toLowerCase()}`;
    // One of the deploy's own calls. Repeating one (a retry after a revert) is harmless.
    if (calls.has(key)) continue;
    // The demo files are written through EAS. Their content is the deployer's, like anyone's
    // published files: it is not decoded here, and "immutable" speaks only of the contracts.
    if (
      record.demoContent &&
      getAddress(tx.to) === getAddress(plan.eas) &&
      EAS_WRITE_SELECTORS.has(tx.input.slice(0, 10) as Hex)
    )
      continue;
    problems.push(`Transaction ${i} (${txs[i]}) is a call the deploy doesn't make.`);
    break;
  }
  if (!plan.deploysEas) {
    problems.push("EAS and its schema registry were already on the chain, so their history can't be proven here.");
  }
  if (problems.length === 0 && creation !== plan.creations.length) {
    problems.push(`The record proves ${creation} of the ${plan.creations.length} contract creations.`);
  }
  return { proven: problems.length === 0, problems };
}

const easNonceAbi = [
  {
    type: "function",
    name: "getNonce",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

/**
 * Whether the deployer can still stand as a default lens: its key has sent nothing beyond the
 * recorded deploy (nonce equals the list), and it has signed no delegated EAS attestation or
 * revocation (EAS's delegation nonce is 0; a browser deploy never uses one). Someone who kept the
 * key could otherwise post under the lens later. Any failed read answers no.
 *
 * This holds at the moment it is read: a delegated signature relayed afterwards is caught at the
 * next check (each time the Explorer opens the network).
 */
export async function deployerLensHolds(client: PublicClient, record: V1DeploymentRecord): Promise<boolean> {
  if (record.txs === undefined) return false;
  try {
    const [count, easNonce] = await Promise.all([
      client.getTransactionCount({ address: record.deployer }),
      client.readContract({ address: record.eas, abi: easNonceAbi, functionName: "getNonce", args: [record.deployer] }),
    ]);
    return count === record.txs.length && easNonce === 0n;
  } catch {
    return false;
  }
}
