/**
 * Demo content for a browser deploy (ADR-0072): a few folders and small files, written by the
 * deploy key through the Explorer's own folder and upload code, so the new chain looks the way
 * v1 did. The poem is inline. The logo needs a storage chunk and its manager.
 */
import { createFolder } from "../efs/createFolder";
import { CHUNK_SIZE } from "../efs/sstore2";
import { UPLOAD_CANCELLED, uploadOnchainFile } from "../efs/uploadOnchainFile";
import { CANCELLED, type EngineContext, type Step } from "./engine";
import type { DeployPlan, Hex } from "./plan";
import { type Abi, type WalletClient, parseAbi, sha256, zeroAddress } from "viem";

const indexerReads = parseAbi([
  "function rootAnchorUID() view returns (bytes32)",
  "function resolvePath(bytes32 parentUID, string name) view returns (bytes32)",
  "function resolveAnchor(bytes32 parentUID, string name, bytes32 schema) view returns (bytes32)",
  "function getParent(bytes32 anchorUID) view returns (bytes32)",
]) as Abi;

const edgeReads = parseAbi([
  "function isActiveEdge(address attester, bytes32 targetID, bytes32 definition, bytes32 schema) view returns (bool)",
  "function getActivePinTarget(bytes32 definition, address attester, bytes32 targetSchema) view returns (bytes32)",
]) as Abi;

const easAttest = parseAbi([
  "function attest((bytes32 schema, (address recipient, uint64 expirationTime, bool revocable, bytes32 refUID, bytes data, uint256 value) data) request) payable returns (bytes32)",
]);

export interface DemoFile {
  folder: string;
  name: string;
  contentType: string;
  /** Text, or a same-origin path to fetch the bytes from. */
  text?: string;
  fetchPath?: string;
  /** sha256 of the exact bytes, approved by the Content Lead. The deploy refuses any other bytes,
   * and the history proof recognises the file's storage contract by it (provenance.ts). */
  sha256: Hex;
}

// The 1891 text (Poems, Second Series; public domain), as Project Gutenberg book 2679 gives it.
const HOPE = `Hope is the thing with feathers
That perches in the soul,
And sings the tune without the words,
And never stops at all,

And sweetest in the gale is heard;
And sore must be the storm
That could abash the little bird
That kept so many warm.

I've heard it in the chillest land,
And on the strangest sea;
Yet, never, in extremity,
It asked a crumb of me.

Emily Dickinson
`;

export const DEMO_FILES: readonly DemoFile[] = [
  {
    folder: "poems",
    name: "hope-is-the-thing-with-feathers.txt",
    contentType: "text/plain; charset=utf-8",
    text: HOPE,
    sha256: "0x4a1d9b5af30b4843d58b50a5e6818ae6f0fcaf3dc7182c629546a6a2da47af56",
  },
  {
    folder: "images",
    name: "efs-logo.png",
    contentType: "image/png",
    // The Explorer header's logo, served by this site.
    fetchPath: "/efs-logo.png",
    sha256: "0xf50a3e1f804664b994f788b9a8e15f40e338a1c84d5eaa513d2c6e9a627de168",
  },
];

/** The sha256 of every demo file, for the history proof. */
export const DEMO_SHA256: ReadonlySet<string> = new Set(DEMO_FILES.map(f => f.sha256.toLowerCase()));

async function bytesOf(f: DemoFile): Promise<Uint8Array> {
  const bytes = await readBytes(f);
  if (sha256(bytes) !== f.sha256.toLowerCase()) {
    throw new Error(`Demo file ${f.name} isn't the approved copy (its sha256 differs).`);
  }
  // A larger file than inline (`data:`) goes to one storage contract plus its manager, which the
  // history proof recognises; more than one chunk it would not.
  if (bytes.length > CHUNK_SIZE) {
    throw new Error(`Demo file ${f.name} is ${bytes.length} bytes; a demo file must fit one storage chunk.`);
  }
  return bytes;
}

async function readBytes(f: DemoFile): Promise<Uint8Array> {
  if (f.text !== undefined) return new TextEncoder().encode(f.text);
  const res = await fetch(f.fetchPath!, { cache: "no-store" });
  if (!res.ok) throw new Error(`Couldn't load ${f.fetchPath} (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Report the receipts the folder and upload helpers already wait for, without polling twice. */
function trackingClient(ctx: EngineContext): EngineContext["publicClient"] {
  const client = ctx.publicClient;
  return {
    ...client,
    async waitForTransactionReceipt(args) {
      const r = await client.waitForTransactionReceipt(args);
      ctx.onReceipt?.({ hash: r.transactionHash, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice });
      return r;
    },
  };
}

/** The wallet client, with every sent hash reported to the engine (for the provenance list). */
function reporting(ctx: EngineContext): WalletClient {
  const wc = ctx.walletClient;
  return {
    ...wc,
    async sendTransaction(args: any) {
      const h = await wc.sendTransaction(args);
      ctx.onSent?.(h);
      return h;
    },
    async writeContract(args: any) {
      const h = await wc.writeContract(args);
      ctx.onSent?.(h);
      return h;
    },
  } as WalletClient;
}

async function folderUID(ctx: EngineContext, plan: DeployPlan, name: string): Promise<Hex> {
  const root = (await ctx.publicClient.readContract({
    address: plan.proxies.EFSIndexer,
    abi: indexerReads,
    functionName: "rootAnchorUID",
  })) as Hex;
  return (await ctx.publicClient.readContract({
    address: plan.proxies.EFSIndexer,
    abi: indexerReads,
    functionName: "resolveAnchor",
    args: [root, name, "0x0000000000000000000000000000000000000000000000000000000000000000"],
  })) as Hex;
}

const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000";

export function demoContentSteps(plan: DeployPlan, files: readonly DemoFile[] = DEMO_FILES): Step[] {
  const u = plan.schemaUIDs;
  const p = plan.proxies;
  const folders = [...new Set(files.map(f => f.folder))];

  const folderSteps: Step[] = folders.map(name => ({
    id: `demo:folder:${name}`,
    label: `Create the /${name} folder`,
    async done(ctx) {
      const uid = await folderUID(ctx, plan, name);
      if (uid === ZERO) return false;
      return (await ctx.publicClient.readContract({
        address: p.EdgeResolver,
        abi: edgeReads,
        functionName: "isActiveEdge",
        args: [plan.deployer, uid, u.DATA, u.TAG],
      })) as boolean;
    },
    async run(ctx) {
      const root = (await ctx.publicClient.readContract({
        address: p.EFSIndexer,
        abi: indexerReads,
        functionName: "rootAnchorUID",
      })) as Hex;
      const wc = reporting(ctx);
      await createFolder({
        name,
        parentAnchorUID: root,
        anchorParent: { refUID: root, recipient: zeroAddress },
        account: plan.deployer,
        publicClient: trackingClient(ctx),
        attest: async ({ args }) =>
          wc.writeContract({
            address: plan.eas,
            abi: easAttest,
            functionName: "attest",
            args: args as any,
            account: ctx.walletClient.account,
            chain: ctx.walletClient.chain,
          }),
        indexerAddress: p.EFSIndexer,
        indexerAbi: indexerReads,
        edgeResolverAddress: p.EdgeResolver,
        edgeResolverAbi: edgeReads,
        anchorSchemaUID: u.ANCHOR,
        tagSchemaUID: u.TAG,
        dataSchemaUID: u.DATA,
        onProgress: ctx.log,
      });
    },
  }));

  const fileSteps: Step[] = files.map(f => ({
    id: `demo:file:${f.folder}/${f.name}`,
    label: `Write /${f.folder}/${f.name}`,
    async done(ctx) {
      const folder = await folderUID(ctx, plan, f.folder);
      if (folder === ZERO) return false;
      const anchor = (await ctx.publicClient.readContract({
        address: p.EFSIndexer,
        abi: indexerReads,
        functionName: "resolveAnchor",
        args: [folder, f.name, u.DATA],
      })) as Hex;
      if (anchor === ZERO) return false;
      const placed = (await ctx.publicClient.readContract({
        address: p.EdgeResolver,
        abi: edgeReads,
        functionName: "getActivePinTarget",
        args: [anchor, plan.deployer, u.DATA],
      })) as Hex;
      return placed !== ZERO;
    },
    async run(ctx) {
      const folder = await folderUID(ctx, plan, f.folder);
      await uploadOnchainFile({
        name: f.name,
        bytes: await bytesOf(f),
        contentType: f.contentType,
        parentAnchorUID: folder,
        walletClient: reporting(ctx),
        publicClient: trackingClient(ctx),
        isCancelled: ctx.isCancelled,
        chainId: plan.chainId,
        easAddress: plan.eas,
        indexerAddress: p.EFSIndexer,
        indexerAbi: indexerReads,
        anchorSchemaUID: u.ANCHOR,
        dataSchemaUID: u.DATA,
        propertySchemaUID: u.PROPERTY,
        pinSchemaUID: u.PIN,
        tagSchemaUID: u.TAG,
        mirrorSchemaUID: u.MIRROR,
        edgeResolverAddress: p.EdgeResolver,
        edgeResolverAbi: edgeReads,
        onProgress: ctx.log,
      }).catch(e => {
        if (e instanceof Error && e.message === UPLOAD_CANCELLED) throw new Error(CANCELLED);
        throw e;
      });
    },
  }));

  return [...folderSteps, ...fileSteps];
}
