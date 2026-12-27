/**
 * Demo content for a browser deploy (ADR-0072): a few folders and small files, written by the
 * deploy key through the Explorer's own folder and upload code, so the new chain looks the way
 * v1 did. Each file is small enough to ride inline as a `data:` mirror (no storage deploys).
 *
 * Every write goes through EAS `attest` / `multiAttest`, the only calls provenance.ts allows
 * besides the deploy's own, and every hash is reported to `onSent` for the record.
 */
import { createFolder } from "../efs/createFolder";
import { uploadOnchainFile } from "../efs/uploadOnchainFile";
import type { EngineContext, Step } from "./engine";
import type { DeployPlan, Hex } from "./plan";
import { type Abi, type WalletClient, parseAbi, zeroAddress } from "viem";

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
}

const HOPE = `"Hope" is the thing with feathers -
That perches in the soul -
And sings the tune without the words -
And never stops - at all -

And sweetest - in the Gale - is heard -
And sore must be the storm -
That could abash the little Bird
That kept so many warm -

I've heard it in the chillest land -
And on the strangest Sea -
Yet - never - in Extremity,
It asked a crumb - of me.

Emily Dickinson
`;

export const DEMO_FILES: readonly DemoFile[] = [
  {
    folder: "poems",
    name: "hope-is-the-thing-with-feathers.txt",
    contentType: "text/plain; charset=utf-8",
    text: HOPE,
  },
  { folder: "images", name: "efs-logo.svg", contentType: "image/svg+xml", fetchPath: "/logo.svg" },
];

/** The inline (`data:`) limit. A larger file would deploy storage contracts the plan can't prove. */
const DEMO_MAX_BYTES = 4096;

async function bytesOf(f: DemoFile): Promise<Uint8Array> {
  const bytes = await readBytes(f);
  if (bytes.length > DEMO_MAX_BYTES) {
    throw new Error(`Demo file ${f.name} is ${bytes.length} bytes; demo files must fit inline (${DEMO_MAX_BYTES}).`);
  }
  return bytes;
}

async function readBytes(f: DemoFile): Promise<Uint8Array> {
  if (f.text !== undefined) return new TextEncoder().encode(f.text);
  const res = await fetch(f.fetchPath!, { cache: "no-store" });
  if (!res.ok) throw new Error(`Couldn't load ${f.fetchPath} (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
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
        publicClient: ctx.publicClient,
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
        publicClient: ctx.publicClient,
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
      });
    },
  }));

  return [...folderSteps, ...fileSteps];
}
