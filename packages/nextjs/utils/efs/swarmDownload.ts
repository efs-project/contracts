/** Read-only Explorer support, deliberately separate from paste/write transport discovery. */
import { CANONICAL_CONTENT_HASH, verifyContentHash } from "~~/utils/efs/transports";

const PUBLIC_ROOT = /^bzz:\/\/([0-9a-f]{64})\/?(?![\s\S])/;
const MAX_BYTES = 16 * 1024 * 1024;
const ZERO = `0x${"0".repeat(64)}`;
/**
 * How many of the author's mirrors to search for the router's choice. The router scans the
 * author's newest 500 (ADR-0020); this scans oldest-first, so it covers twice that. A root
 * beyond it reads as stale and is refused, never checked against the wrong claim.
 */
const MAX_MIRROR_SCAN = 1000;
const MIRROR_PAGE = 50;

export type SwarmSelection = { uri: string; scope: string };

/** A router result must not become a download for another chain, router, anchor, path or ordered lens list. */
export function swarmReadScope(
  chain: number,
  router: string | undefined,
  anchor: string,
  path: readonly string[],
  lenses: readonly string[],
) {
  return JSON.stringify([chain, router, anchor, path, lenses]);
}

/** The public root the router selected for the current view, or null when the selection belongs to another view. */
export function currentSwarmSelection(selected: SwarmSelection | undefined, scope: string): string | null {
  if (!selected || selected.scope !== scope) return null;
  return PUBLIC_ROOT.test(selected.uri) ? selected.uri : null;
}

/** The configured Bee origin, or null when the build has none (or an unusable one). */
export function swarmGatewayOrigin(origin = process.env.NEXT_PUBLIC_SWARM_GATEWAY): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    // Accept a canonical HTTPS origin only; never pass secrets, a query or a
    // custom base path from configuration into a browser request or diagnostic.
    if (url.protocol !== "https:" || (origin !== url.origin && origin !== url.origin + "/")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export class SwarmDownloadOnly extends Error {
  readonly publicUri: string | null;
  constructor(uri: string) {
    super("This file is stored on Swarm. The Explorer doesn't preview Swarm files; download it instead.");
    this.name = "SwarmDownloadOnly";
    this.publicUri = PUBLIC_ROOT.test(uri) ? uri : null;
  }
}

export function swarmMirrorDetails(uri: string) {
  if (!/^bzz:/i.test(uri.trimStart())) return null;
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  // Longer references can contain a decryption key. Do not render them even as inert text or title.
  if (!ref) return { label: "Unsupported Swarm locator (redacted)", publicUri: null };
  return { label: uri, publicUri: uri };
}

/**
 * The winning author's hash claim for a router-selected Swarm root.
 *
 * - `claim`: the author bound a canonical `contentHash` (specs/10 §2.1 base16) — the bytes are checked against it.
 * - `no-claim`: the author bound no `contentHash`, so nothing can be checked.
 * - `unsupported-claim`: a `contentHash` in a form this Explorer can't check (e.g. base32, or malformed).
 * - `stale`: the router's choice no longer matches the chain (another author wins, or the mirror was revoked).
 */
export type SwarmClaim =
  | { kind: "claim"; attester: string; dataUID: string; contentHash: string }
  | { kind: "no-claim"; attester: string; dataUID: string }
  | { kind: "unsupported-claim"; attester: string; dataUID: string }
  | { kind: "stale" };

/** The chain reads `readSwarmClaim` needs — injected so the policy is testable without a node. */
export interface SwarmClaimReader {
  dataSchema: string;
  propertySchema: string;
  /** EdgeResolver.getActivePinTarget(anchor, attester, schema). */
  pinTarget(anchor: string, attester: string, schema: string): Promise<string>;
  /** Indexer.resolveAnchor(parent, name, schema). */
  resolveAnchor(parent: string, name: string, schema: string): Promise<string>;
  /** Indexer.getReferencingBySchemaAndAttesterCount(dataUID, MIRROR, attester): the author's mirrors, revoked included. */
  mirrorCount(dataUID: string, attester: string): Promise<number>;
  /** EFSFileView.getDataMirrors(dataUID, attester, start, length) — lens-scoped, active only. */
  lensMirrorUris(dataUID: string, attester: string, start: number, length: number): Promise<string[]>;
  /** The PROPERTY attestation's schema UID and its decoded string value. */
  property(uid: string): Promise<{ schema: string; value: string }>;
}

const isZero = (uid: string | null | undefined) => !uid || uid.toLowerCase() === ZERO;
const sameUid = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Re-derive, from the chain, whose file the router served and that author's `contentHash`.
 *
 * Mirrors the router's lens walk (first attester with an active placement PIN wins, ADR-0031) and
 * then requires that author's own active mirrors to contain `uri`, so the hash we check is the same
 * author's claim the router's mirror came from (ADR-0013/0014) — never another attester's.
 */
export async function readSwarmClaim(
  reader: SwarmClaimReader,
  args: { fileAnchor: string; lenses: readonly string[]; uri: string },
): Promise<SwarmClaim> {
  if (!PUBLIC_ROOT.test(args.uri)) return { kind: "stale" };
  let attester: string | null = null;
  let dataUID: string | null = null;
  for (const lens of args.lenses) {
    const target = await reader.pinTarget(args.fileAnchor, lens, reader.dataSchema);
    if (!isZero(target)) {
      attester = lens;
      dataUID = target;
      break;
    }
  }
  if (!attester || !dataUID) return { kind: "stale" };

  const total = Math.min(await reader.mirrorCount(dataUID, attester), MAX_MIRROR_SCAN);
  let found = false;
  for (let start = 0; start < total && !found; start += MIRROR_PAGE) {
    const uris = await reader.lensMirrorUris(dataUID, attester, start, MIRROR_PAGE);
    found = uris.includes(args.uri);
  }
  if (!found) return { kind: "stale" };

  const keyAnchor = await reader.resolveAnchor(dataUID, "contentHash", reader.propertySchema);
  if (isZero(keyAnchor)) return { kind: "no-claim", attester, dataUID };
  const propertyUID = await reader.pinTarget(keyAnchor, attester, reader.propertySchema);
  if (isZero(propertyUID)) return { kind: "no-claim", attester, dataUID };
  const property = await reader.property(propertyUID);
  const contentHash = property.value.trim().toLowerCase();
  if (!sameUid(property.schema, reader.propertySchema) || !CANONICAL_CONTENT_HASH.test(contentHash))
    return { kind: "unsupported-claim", attester, dataUID };
  return { kind: "claim", attester, dataUID, contentHash };
}

/** Checks downloaded bytes against a claim. Only a `claim` can verify or mismatch. */
export function checkSwarmBytes(bytes: Uint8Array, claim: SwarmClaim): "verified" | "mismatch" | "unverified" {
  if (claim.kind !== "claim") return "unverified";
  return verifyContentHash(bytes, claim.contentHash) ? "verified" : "mismatch";
}

/** Explicit user action only. The gateway chooses the bytes, never the filename/MIME or a redirect target. */
export async function fetchSwarmBytes(
  uri: string,
  origin = process.env.NEXT_PUBLIC_SWARM_GATEWAY,
  fetchImpl = globalThis.fetch,
): Promise<Uint8Array> {
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  const base = swarmGatewayOrigin(origin);
  if (!ref || !base) throw new Error("Swarm download requires a public root and a configured HTTPS Bee origin.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetchImpl(`${base}/bzz/${ref}/`, {
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`The Swarm gateway did not return the file (HTTP ${response.status}).`);
    }
    const reader = response.body.getReader();
    // Grow a bounded buffer, not a list of wrappers (tiny chunks can otherwise
    // consume much more memory than their total byte length).
    let bytes = new Uint8Array(0);
    let size = 0;
    try {
      if (Number(response.headers.get("content-length")) > MAX_BYTES) {
        await reader.cancel();
        throw new Error("Swarm download exceeds 16 MiB.");
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          await reader.cancel();
          throw new Error("Swarm download exceeds 16 MiB.");
        }
        if (bytes.length < size) {
          const next = new Uint8Array(Math.min(MAX_BYTES, Math.max(size, 16384, bytes.length * 2)));
          next.set(bytes);
          bytes = next;
        }
        bytes.set(value, size - value.byteLength);
      }
    } finally {
      reader.releaseLock();
    }
    return bytes.slice(0, size);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("The Swarm gateway took longer than 30 seconds.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
