/**
 * createFolder — plain async seam for "+ Add → Folder" (no React).
 *
 * A folder a person can see is two records, not one:
 *   1. the generic ANCHOR (forSchema 0) — permanent, and unique per (parent, name,
 *      forSchema) across ALL accounts, so the folder name may already be taken by
 *      anyone, including this account before it deleted the folder (a file of the
 *      same name is a different anchor and doesn't take it);
 *   2. this account's visibility TAG on that anchor (ADR-0038 / ADR-0041): a folder
 *      is listed for a lens iff that lens has an active
 *      TAG(definition = DATA schema, refUID = folder).
 *
 * So "create folder" is done when this account's TAG is active, whether or not the
 * anchor was already there. The outcome says exactly what was written, and a
 * missing TAG is an error, never a success: a folder without it confirms on chain
 * and is then absent from the account's own listing.
 */
import type { AttestFn } from "./uploadOnchainFile";
import { decodeEventLog, encodeAbiParameters, parseAbiItem, zeroAddress, zeroHash } from "viem";
import type { Abi, PublicClient, TransactionReceipt } from "viem";

export interface CreateFolderArgs {
  /** NFC-normalized, already validated anchor name. */
  name: string;
  /** The folder being listed: the key for the "does this name exist" lookup. */
  parentAnchorUID: `0x${string}`;
  /** How a new child anchor points at its parent (see `childAnchorParent`). */
  anchorParent: { refUID: `0x${string}`; recipient: `0x${string}` };
  /** The account that attests, i.e. whose listing the folder must show up in. */
  account: `0x${string}`;

  publicClient: PublicClient;
  attest: AttestFn;

  indexerAddress: `0x${string}`;
  indexerAbi: Abi;
  edgeResolverAddress: `0x${string}`;
  edgeResolverAbi: Abi;

  anchorSchemaUID: `0x${string}`;
  tagSchemaUID: `0x${string}`;
  dataSchemaUID: `0x${string}`;

  onProgress?: (msg: string) => void;
}

export type CreateFolderOutcome =
  /** New anchor and this account's visibility TAG: two transactions. */
  | { kind: "created"; anchorUID: `0x${string}` }
  /** The anchor already existed; this account's visibility TAG was added: one transaction. */
  | { kind: "shown"; anchorUID: `0x${string}` }
  /** The anchor exists and this account already shows it: NOTHING was written. */
  | { kind: "exists"; anchorUID: `0x${string}` };

/**
 * The anchor is there but this account's visibility TAG did not land, so the folder
 * is not in the account's listing. Retrying the same name repairs it (the retry
 * finds the anchor and writes only the TAG).
 */
export class FolderHiddenError extends Error {
  readonly anchorUID: `0x${string}`;
  /** True when this call created the anchor (one transaction did land). */
  readonly anchorCreated: boolean;
  constructor(anchorUID: `0x${string}`, anchorCreated: boolean, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(
      (anchorCreated
        ? "The folder was created, but the step that shows it in your view did not go through"
        : "The folder already exists, but the step that shows it in your view did not go through") +
        `, so it is still hidden. Add the folder again to finish. (${why})`,
    );
    this.name = "FolderHiddenError";
    this.anchorUID = anchorUID;
    this.anchorCreated = anchorCreated;
  }
}

const ANCHOR_PARAMS = [
  { type: "string", name: "name" },
  { type: "bytes32", name: "forSchema" },
] as const;
const TAG_PARAMS = [
  { type: "bytes32", name: "definition" },
  { type: "int256", name: "weight" },
] as const;
const ATTESTED = parseAbiItem(
  "event Attested(address indexed recipient, address indexed attester, bytes32 uid, bytes32 indexed schemaUID)",
);

function attestedUID(receipt: TransactionReceipt): `0x${string}` | undefined {
  for (const log of receipt.logs) {
    try {
      const event = decodeEventLog({ abi: [ATTESTED], data: log.data, topics: log.topics });
      return event.args.uid;
    } catch {
      // not the Attested event
    }
  }
  return undefined;
}

export async function createFolder(args: CreateFolderArgs): Promise<CreateFolderOutcome> {
  const { name, parentAnchorUID, anchorParent, account, publicClient, attest, onProgress } = args;

  /** Send one attestation and wait for it; throws unless it mined successfully. */
  const send = async (request: unknown, what: string): Promise<TransactionReceipt> => {
    const hash = await attest({ functionName: "attest", args: [request] }, { silent: true });
    if (!hash) throw new Error(`No transaction was sent for the ${what}.`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`The ${what} transaction reverted (${hash}).`);
    return receipt;
  };

  // A failed lookup throws: without it we cannot tell "new" from "already there".
  const existing = (await publicClient.readContract({
    address: args.indexerAddress,
    abi: args.indexerAbi,
    functionName: "resolveAnchor",
    args: [parentAnchorUID, name, zeroHash],
  })) as `0x${string}`;

  let anchorUID: `0x${string}`;
  const anchorCreated = !existing || existing === zeroHash;
  if (anchorCreated) {
    onProgress?.("Creating the folder…");
    const receipt = await send(
      {
        schema: args.anchorSchemaUID,
        data: {
          recipient: anchorParent.recipient,
          expirationTime: 0n,
          revocable: false,
          refUID: anchorParent.refUID,
          data: encodeAbiParameters(ANCHOR_PARAMS, [name, zeroHash]),
          value: 0n,
        },
      },
      "folder",
    );
    const uid = attestedUID(receipt);
    if (!uid) throw new Error("Could not read the new folder's UID from the transaction.");
    anchorUID = uid;
  } else {
    anchorUID = existing;
    const shown = (await publicClient.readContract({
      address: args.edgeResolverAddress,
      abi: args.edgeResolverAbi,
      functionName: "isActiveEdge",
      args: [account, anchorUID, args.dataSchemaUID, args.tagSchemaUID],
    })) as boolean;
    if (shown) return { kind: "exists", anchorUID };
    onProgress?.("A folder with this name already exists; adding it to your view…");
  }

  // Visibility TAG. weight = 1 is the convention; the kernel does not read it (ADR-0041 §4).
  try {
    await send(
      {
        schema: args.tagSchemaUID,
        data: {
          recipient: zeroAddress,
          expirationTime: 0n,
          revocable: true,
          refUID: anchorUID,
          data: encodeAbiParameters(TAG_PARAMS, [args.dataSchemaUID, 1n]),
          value: 0n,
        },
      },
      "visibility tag",
    );
  } catch (cause) {
    throw new FolderHiddenError(anchorUID, anchorCreated, cause);
  }
  return { kind: anchorCreated ? "created" : "shown", anchorUID };
}
