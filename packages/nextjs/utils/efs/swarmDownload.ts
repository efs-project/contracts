/** Read-only Explorer support, deliberately separate from paste/write transport discovery. */
import { CANONICAL_CONTENT_HASH, verifyContentHash } from "~~/utils/efs/transports";

const PUBLIC_ROOT = /^bzz:\/\/([0-9a-f]{64})\/?(?![\s\S])/;
const MAX_BYTES = 16 * 1024 * 1024;
const ZERO = `0x${"0".repeat(64)}`;
/**
 * The router only looks at an author's newest 500 mirror entries (10 pages of 50, newest first,
 * revoked ones included; ADR-0020). Search exactly that window, so the root it served is found.
 */
const ROUTER_MIRROR_WINDOW = 500;
const MIRROR_PAGE = 50;

/** `uri` is null when the router chose a Swarm link the Explorer can't open (key-bearing, path, ENS, …). */
export type SwarmSelection = { uri: string | null; scope: string };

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

/**
 * The router's Swarm choice for the current view: the public root, `"unsupported"` for a Swarm
 * link the Explorer can't open, or null when there is none or it belongs to another view.
 */
export function currentSwarmSelection(
  selected: SwarmSelection | undefined,
  scope: string,
): string | null | "unsupported" {
  if (!selected || selected.scope !== scope) return null;
  return selected.uri && PUBLIC_ROOT.test(selected.uri) ? selected.uri : "unsupported";
}

/** Whether this build has a Swarm gateway: its origin, `"unset"`, or `"invalid"` (not a bare HTTPS origin). */
export function swarmGatewayStatus(origin = process.env.NEXT_PUBLIC_SWARM_GATEWAY): string | "unset" | "invalid" {
  if (!origin) return "unset";
  return swarmGatewayOrigin(origin) ?? "invalid";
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

// Quotes, backslashes, C0/C1 controls and invisible format characters (zero-width, bidi, BOM).
// Stripped before matching so a disguised scheme or key can't slip past by spelling.
const DISGUISE =
  /["'\\\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const KEY_SHAPED = /[0-9a-f]{128}/i;

export const HIDDEN_SWARM_LINK = "Private Swarm link (hidden)";

/** Whether a mirror URI is a Swarm link (`bzz:`), however it is disguised. */
export function isSwarmUri(uri: string): boolean {
  return /^\s*bzz:/i.test(uri.replace(DISGUISE, ""));
}

/**
 * What the Explorer may show for a mirror URI. An encrypted Swarm reference is 128 hex digits and
 * carries its decryption key, so any URI containing that shape — any scheme, gateway URLs included —
 * is hidden, as are Swarm links that aren't a plain public root. The value stays public on chain;
 * this only keeps the Explorer's file views from echoing it.
 */
export function mirrorDisplay(uri: string): { label: string; hidden: boolean; swarm: boolean } {
  const plain = uri.replace(DISGUISE, "");
  const swarm = /^\s*bzz:/i.test(plain);
  if (KEY_SHAPED.test(plain)) return { label: HIDDEN_SWARM_LINK, hidden: true, swarm };
  if (swarm && !PUBLIC_ROOT.test(uri))
    return { label: "Swarm link the Explorer can't open (hidden)", hidden: true, swarm };
  return { label: uri, hidden: false, swarm };
}

/**
 * The winning author's hash claim for a router-selected Swarm root.
 *
 * - `claim`: the author bound a readable `contentHash` (specs/10 §2.2: base16, or base32 accepted on read);
 *   `contentHash` is its base16 spelling, which the bytes are checked against.
 * - `no-claim`: the author bound no `contentHash`, so nothing can be checked.
 * - `unsupported-claim`: the author bound a `contentHash` this Explorer can't read (malformed, a bare `0x`
 *   digest, an unknown hash function). Fail closed: the author made a claim we can't honour, so don't download.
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

  const total = await reader.mirrorCount(dataUID, attester);
  let found = false;
  for (let start = Math.max(0, total - ROUTER_MIRROR_WINDOW); start < total && !found; start += MIRROR_PAGE) {
    const uris = await reader.lensMirrorUris(dataUID, attester, start, Math.min(MIRROR_PAGE, total - start));
    found = uris.includes(args.uri);
  }
  if (!found) return { kind: "stale" };

  const keyAnchor = await reader.resolveAnchor(dataUID, "contentHash", reader.propertySchema);
  if (isZero(keyAnchor)) return { kind: "no-claim", attester, dataUID };
  const propertyUID = await reader.pinTarget(keyAnchor, attester, reader.propertySchema);
  if (isZero(propertyUID)) return { kind: "no-claim", attester, dataUID };
  const property = await reader.property(propertyUID);
  const contentHash = sameUid(property.schema, reader.propertySchema) ? readableClaim(property.value) : null;
  if (!contentHash) return { kind: "unsupported-claim", attester, dataUID };
  return { kind: "claim", attester, dataUID, contentHash };
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * A `contentHash` value in a form specs/10 §2.2 lets readers check, as its base16 spelling, or null.
 * Exact spellings only: base16 must be lowercase `f…`; base32 is RFC 4648 lowercase, unpadded, with
 * zero trailing bits. A sha2-256 (`12`) or keccak-256 (`1b`) 32-byte multihash.
 */
export function readableClaim(value: string): string | null {
  if (CANONICAL_CONTENT_HASH.test(value)) return value;
  if (!/^b[a-z2-7]+$/.test(value)) return null;
  const bytes: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const c of value.slice(1)) {
    acc = ((acc << 5) | BASE32.indexOf(c)) & 0xffff; // only the low bits are ever read
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  if (bits >= 5 || (acc & ((1 << bits) - 1)) !== 0) return null; // not the one unpadded spelling
  const base16 = "f" + bytes.map(b => b.toString(16).padStart(2, "0")).join("");
  return CANONICAL_CONTENT_HASH.test(base16) ? base16 : null;
}

/** Checks downloaded bytes against a claim. Only a `claim` can verify or mismatch. */
export function checkSwarmBytes(bytes: Uint8Array, claim: SwarmClaim): "verified" | "mismatch" | "unverified" {
  if (claim.kind !== "claim") return "unverified";
  return verifyContentHash(bytes, claim.contentHash) ? "verified" : "mismatch";
}

/** The gateway stopped sending for this long: give up rather than hang. Reset on every chunk. */
const STALL_MS = 30_000;

export type SwarmFetchOptions = {
  origin?: string;
  fetchImpl?: typeof fetch;
  /** Cancel the download (the person moved to another file, or the view unmounted). */
  signal?: AbortSignal;
  stallMs?: number;
};

/** Thrown when `signal` cancels the download; callers drop it silently. */
export class SwarmDownloadCancelled extends Error {
  constructor() {
    super("Swarm download cancelled.");
    this.name = "SwarmDownloadCancelled";
  }
}

/** Explicit user action only. The gateway chooses the bytes, never the filename/MIME or a redirect target. */
export async function fetchSwarmBytes(uri: string, options: SwarmFetchOptions = {}): Promise<Uint8Array> {
  const { fetchImpl = globalThis.fetch, signal, stallMs = STALL_MS } = options;
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  const base = swarmGatewayOrigin("origin" in options ? options.origin : process.env.NEXT_PUBLIC_SWARM_GATEWAY);
  if (!ref || !base) throw new Error("This Explorer isn't set up to download Swarm files.");
  const host = new URL(base).host;
  if (signal?.aborted) throw new SwarmDownloadCancelled();

  const controller = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // Abort the request AND cancel the reader: a body that ignores the abort signal (seen under GC
  // pressure, and in any non-browser fetch) would otherwise leave read() pending forever.
  const cancel = () => {
    controller.abort();
    reader?.cancel().catch(() => {});
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      cancel();
    }, stallMs);
  };
  signal?.addEventListener("abort", cancel);
  // Never report a cut-short body as success: an abort can leave read() resolving {done: true}.
  const stop = () => {
    if (signal?.aborted) throw new SwarmDownloadCancelled();
    if (stalled) throw new Error(`${host} stopped sending the file.`);
  };
  arm();
  try {
    let response: Response;
    try {
      response = await fetchImpl(`${base}/bzz/${ref}/`, {
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        signal: controller.signal,
      });
    } catch {
      stop();
      // A redirect, a CORS refusal and being offline all surface as the same TypeError.
      throw new Error(`Couldn't reach ${host}. It may be offline or may not allow this site.`);
    }
    stop();
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${host} didn't return the file (HTTP ${response.status}).`);
    }
    const body = response.body.getReader();
    reader = body;
    // Grow a bounded buffer, not a list of wrappers (tiny chunks can otherwise
    // consume much more memory than their total byte length).
    let bytes = new Uint8Array(0);
    let size = 0;
    try {
      if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error(TOO_LARGE);
      for (;;) {
        arm();
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await body.read();
        } catch (error) {
          stop();
          throw error;
        }
        stop();
        if (chunk.done) break;
        const value = chunk.value;
        size += value.byteLength;
        if (size > MAX_BYTES) throw new Error(TOO_LARGE);
        if (bytes.length < size) {
          const next = new Uint8Array(Math.min(MAX_BYTES, Math.max(size, 16384, bytes.length * 2)));
          next.set(bytes);
          bytes = next;
        }
        bytes.set(value, size - value.byteLength);
      }
    } finally {
      await body.cancel().catch(() => {});
      body.releaseLock();
    }
    return bytes.slice(0, size);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

const TOO_LARGE = "This file is larger than 16 MiB, the most the Explorer downloads from Swarm.";
