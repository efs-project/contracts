/**
 * Chain reads shared by the deploy engine and the verifier (ADR-0072).
 */
import { easAbi, indexerAbi } from "./abis";
import type { Address, Hex } from "./plan";
import { BOOTSTRAP_SCAFFOLDING } from "./schemas";
import { type PublicClient, encodeAbiParameters, getAddress, getContractAddress } from "viem";

/** ERC-1967 slots. */
export const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
export const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as const;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
const ZERO_HASH = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

/** OZ v5 TransparentUpgradeableProxy creates its ProxyAdmin with `new` as its first creation (nonce 1). */
export function proxyAdminOf(proxy: Address): Address {
  return getContractAddress({ from: proxy, nonce: 1n });
}

export function slotAddress(word: Hex | undefined): Address {
  if (!word || word === "0x") return ZERO_ADDRESS;
  return getAddress(`0x${word.slice(-40)}`);
}

/**
 * Check every anchor the bootstrap creates is the canonical one: attested by the SystemAccount,
 * under ANCHOR, with the right parent, non-revocable, unrevoked, never expiring, and carrying exactly
 * `abi.encode(name, bytes32(0))`. Returns the problems found (empty = canonical), plus the
 * /transports anchor UID when it exists.
 *
 * A root anchor attested by anyone else before bootstrap would make every reader of this chain see
 * foreign scaffolding, so the engine runs this before sealing and the verifier runs it on every record.
 */
export async function checkScaffolding(
  client: PublicClient,
  args: { indexer: Address; eas: Address; systemAccount: Address; anchorSchemaUID: Hex },
): Promise<{ problems: string[]; transportsUID: Hex }> {
  const problems: string[] = [];
  const uids: Hex[] = [];
  let transportsUID: Hex = ZERO_HASH;
  for (let i = 0; i < BOOTSTRAP_SCAFFOLDING.length; i++) {
    const spec = BOOTSTRAP_SCAFFOLDING[i];
    const parent = spec.parentIndex < 0 ? ZERO_HASH : uids[spec.parentIndex];
    const path = spec.parentIndex < 0 ? "/" : `${spec.name} (under anchor ${spec.parentIndex})`;
    const uid =
      spec.parentIndex < 0
        ? ((await client.readContract({
            address: args.indexer,
            abi: indexerAbi,
            functionName: "rootAnchorUID",
          })) as Hex)
        : parent === ZERO_HASH
          ? ZERO_HASH
          : ((await client.readContract({
              address: args.indexer,
              abi: indexerAbi,
              functionName: "resolvePath",
              args: [parent, spec.name],
            })) as Hex);
    uids.push(uid);
    if (uid === ZERO_HASH) {
      problems.push(`The bootstrap anchor ${path} is missing.`);
      continue;
    }
    if (spec.name === "transports") transportsUID = uid;
    const a = await client.readContract({
      address: args.eas,
      abi: easAbi,
      functionName: "getAttestation",
      args: [uid],
    });
    const want = encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [spec.name, ZERO_HASH]);
    const ok =
      getAddress(a.attester) === getAddress(args.systemAccount) &&
      a.schema === args.anchorSchemaUID &&
      a.refUID === parent &&
      a.revocable === false &&
      a.revocationTime === 0n &&
      a.expirationTime === 0n &&
      a.recipient === ZERO_ADDRESS &&
      a.data.toLowerCase() === want.toLowerCase();
    if (!ok) problems.push(`The bootstrap anchor ${path} (${uid}) was not written by the system account as expected.`);
  }
  return { problems, transportsUID };
}
