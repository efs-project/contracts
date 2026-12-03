/**
 * Explorer support for Swarm mirrors, and the author-claim check every external mirror uses:
 * whose file the router served, and does the fetched copy match that author's `contentHash`.
 */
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

const ENV_GATEWAY = process.env.NEXT_PUBLIC_SWARM_GATEWAY;
// Plain http is for a Bee on this machine (development, a local mock) and only by explicit opt-in.
const ENV_ALLOW_LOCAL_HTTP = process.env.NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP === "1";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether this build has a Swarm gateway: its origin, `"unset"`, or `"invalid"`. */
export function swarmGatewayStatus(
  origin = ENV_GATEWAY,
  allowLocalHttp = ENV_ALLOW_LOCAL_HTTP,
): string | "unset" | "invalid" {
  if (!origin?.trim()) return "unset";
  return swarmGatewayOrigin(origin, allowLocalHttp) ?? "invalid";
}

/**
 * The configured Bee API origin, normalised (lowercase host, default port dropped), or null when the
 * build has none or an unusable one. Only a bare origin: no credentials, path, query or fragment ever
 * reach a request or a diagnostic. `https:` always; `http:` only for localhost under the opt-in.
 */
export function swarmGatewayOrigin(origin = ENV_GATEWAY, allowLocalHttp = ENV_ALLOW_LOCAL_HTTP): string | null {
  if (!origin?.trim()) return null;
  try {
    const url = new URL(origin.trim());
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && allowLocalHttp && LOCAL_HOSTS.has(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

/** The gateway URL for a public root, for a link that opens an unverified copy; null without a gateway. */
export function swarmGatewayUrl(uri: string, origin = ENV_GATEWAY, allowLocalHttp = ENV_ALLOW_LOCAL_HTTP) {
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  const base = swarmGatewayOrigin(origin, allowLocalHttp);
  return ref && base ? `${base}/bzz/${ref}/` : null;
}

/** Thrown by the router read for a Swarm mirror: the Explorer never fetches it as a plain preview. */
export class SwarmDownloadOnly extends Error {
  readonly publicUri: string | null;
  /** The router's (author's) content type for the file. */
  readonly contentType: string | null;
  constructor(uri: string, contentType: string | null = null) {
    super("This file is stored on Swarm.");
    this.name = "SwarmDownloadOnly";
    this.publicUri = PUBLIC_ROOT.test(uri) ? uri : null;
    this.contentType = contentType;
  }
}

// Quotes, backslashes, C0/C1 controls and invisible format characters (zero-width, bidi, BOM).
// Stripped before matching so a disguised scheme or key can't slip past by spelling.
const DISGUISE =
  /["'\\\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Hex digits an encrypted Swarm reference carries (32-byte address + 32-byte decryption key). */
const SWARM_KEY_HEX_DIGITS = 128;

/**
 * True when `uri` may carry a Swarm decryption key: some token of it (a host label, path segment,
 * query value or reference) holds 128 or more hex digits after decoding escape runs. The same rule
 * as the v1 SDK's `containsSwarmKey` (sdk ADR-0022; shared vectors in sdk PR #12), so the Explorer,
 * the SDK and v2 agree on what counts as a key:
 * 1. tab, LF and CR are deleted first, as URL parsers do (`<64 hex>\n<64 hex>` is fetched joined);
 * 2. the parsed `new URL(…).href` is scanned too (IDNA maps full-width hex in a host to ASCII);
 * 3. each run of `%XX` escapes is decoded as UTF-8 (`decodeEscapeRuns`);
 * 4. `data:` is exempt: its payload is the file, not a locator.
 * Deliberately broad: an unrelated 128-hex token (a SHA-512 filename) is refused too, because a
 * published key can never be withdrawn.
 */
export function containsSwarmKey(uri: string): boolean {
  const trimmed = uri.trim();
  if (/^data:/i.test(trimmed)) return false;
  const joined = trimmed.replace(/[\t\n\r]/g, "");
  const forms = [joined];
  try {
    forms.push(new URL(joined).href);
  } catch {
    // Not a parseable URL: the raw form alone.
  }
  return forms.some(form =>
    decodeEscapeRuns(form)
      .split(/[/?#&=.@:;,+\s]+/)
      .some(token => (token.match(/[0-9a-f]/gi) ?? []).length >= SWARM_KEY_HEX_DIGITS),
  );
}

/**
 * Decode each run of `%XX` escapes as UTF-8. Valid text decodes exactly as decodeURIComponent would;
 * bytes that aren't text (a key escaped as its raw bytes, overlong forms) stay counted as the two hex
 * digits each escape writes. Unlike a whole-URI decode this can't throw, so one malformed escape
 * elsewhere changes nothing.
 */
function decodeEscapeRuns(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, run => {
    const bytes = Uint8Array.from(run.slice(1).split("%"), hex => Number.parseInt(hex, 16));
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    }
  });
}

/**
 * Whether a URI may carry a key, as written or with quotes and invisible characters stripped. The
 * second scan makes the Explorer stricter than the SDK rule (a vertical tab or zero-width character
 * between the halves still counts here): it only ever hides or refuses more, never less.
 */
function mayCarryKey(uri: string): boolean {
  return containsSwarmKey(uri) || containsSwarmKey(uri.replace(DISGUISE, ""));
}

const HAS_LINE_BREAK = /[\t\n\r]/;

export const HIDDEN_SWARM_LINK = "Private Swarm link (hidden)";

/** Whether a mirror URI is a Swarm link (`bzz:`), however it is disguised. */
export function isSwarmUri(uri: string): boolean {
  return /^\s*bzz:/i.test(uri.replace(DISGUISE, ""));
}

/**
 * What the Explorer may show for a mirror URI. A URI that may carry a Swarm decryption key
 * (`containsSwarmKey`, any scheme, gateway URLs included) is hidden, as is one with a tab or line
 * break (what is stored differs from what a browser would fetch) and a Swarm link that isn't a plain
 * public root. The value stays public on chain; this only keeps the Explorer's file views from
 * echoing or linking it.
 */
export function mirrorDisplay(uri: string): { label: string; hidden: boolean; swarm: boolean } {
  const plain = uri.replace(DISGUISE, "");
  const swarm = /^\s*bzz:/i.test(plain);
  if (mayCarryKey(uri)) return { label: HIDDEN_SWARM_LINK, hidden: true, swarm };
  if (HAS_LINE_BREAK.test(uri)) return { label: "Link with a hidden line break (not shown)", hidden: true, swarm };
  if (swarm && !PUBLIC_ROOT.test(uri))
    return { label: "Swarm link the Explorer can't open (hidden)", hidden: true, swarm };
  return { label: uri, hidden: false, swarm };
}

/**
 * Why the Explorer won't write this mirror URI, or null. Swarm links must be a plain public root
 * (`bzz://<64 hex>/`, the only form it reads back); no URI may carry a key-shaped token (an encrypted
 * Swarm reference holds its decryption key, and a chain record is public forever) or hidden/quote
 * characters (the router strips those, so the written and served URIs would differ).
 */
export function mirrorWriteProblem(uri: string): string | null {
  const plain = uri.replace(DISGUISE, "");
  if (mayCarryKey(uri))
    return isSwarmUri(uri)
      ? "This link seems to contain a private Swarm key. Adding it would publish the key for good. Use the public link (bzz://…/) instead."
      : "This link contains a long code that may be a private key. Links added here are public for good.";
  if (HAS_LINE_BREAK.test(uri)) return "This link contains a tab or line break. Remove it and paste the link again.";
  if (plain !== uri) return "This link contains hidden or quote characters. Remove them and paste it again.";
  if (isSwarmUri(uri) && !PUBLIC_ROOT.test(uri)) return "Only plain public Swarm links (bzz://<64 hex>/) can be added.";
  return null;
}

/**
 * The winning author's hash claim for the mirror the router served.
 *
 * - `claim`: the author bound a readable `contentHash` (specs/10 §2.2: base16, or base32 accepted on read);
 *   `contentHash` is its base16 spelling, which the bytes are checked against.
 * - `no-claim`: the author bound no `contentHash`, so nothing can be checked.
 * - `unsupported-claim`: the author bound a `contentHash` this Explorer can't read (malformed, a bare `0x`
 *   digest, an unknown hash function). Fail closed: the author made a claim we can't honour, so don't download.
 * - `stale`: the router's choice no longer matches the chain (another author wins, or the mirror was revoked).
 */
export type AuthorClaim =
  | { kind: "claim"; attester: string; dataUID: string; contentHash: string }
  | { kind: "no-claim"; attester: string; dataUID: string }
  | { kind: "unsupported-claim"; attester: string; dataUID: string }
  | { kind: "stale" };

/** The chain reads `readAuthorClaim` needs — injected so the policy is testable without a node. */
export interface ClaimReader {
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
export async function readAuthorClaim(
  reader: ClaimReader,
  args: { fileAnchor: string; lenses: readonly string[]; uri: string },
): Promise<AuthorClaim> {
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

/** Checks fetched bytes against a claim. Only a `claim` can verify or mismatch. */
export function checkClaim(bytes: Uint8Array, claim: AuthorClaim): "verified" | "mismatch" | "unverified" {
  if (claim.kind !== "claim") return "unverified";
  return verifyContentHash(bytes, claim.contentHash) ? "verified" : "mismatch";
}

/** Races a promise against a timeout, so a hung RPC never leaves the UI checking forever. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** How fetched mirror bytes fared against their author's fingerprint (`contentHash`). */
export type CheckOutcome = "verified" | "mismatch" | "no-claim" | "unreadable-claim" | "lookup-failed";

/** The outcome for these bytes and this claim. A stale claim (the router's choice moved) counts as a failed lookup. */
export function outcomeOf(claim: AuthorClaim, bytes: Uint8Array): CheckOutcome {
  if (claim.kind === "claim") return checkClaim(bytes, claim) === "verified" ? "verified" : "mismatch";
  if (claim.kind === "no-claim") return "no-claim";
  if (claim.kind === "unsupported-claim") return "unreadable-claim";
  return "lookup-failed";
}

/**
 * The one check every external mirror goes through (https, ipfs, ar, Swarm gateways): look up the
 * winning author's claim for the mirror the router served, and test the fetched bytes against it.
 * Never throws: a missing reader, an RPC error or a timeout is `lookup-failed`.
 */
export async function checkMirrorBytes(
  reader: ClaimReader | null,
  args: { fileAnchor: string; lenses: readonly string[]; uri: string; bytes: Uint8Array },
  timeoutMs = 20_000,
): Promise<CheckOutcome> {
  const claim = await lookupAuthorClaim(reader, args, timeoutMs);
  return claim ? outcomeOf(claim, args.bytes) : "lookup-failed";
}

/**
 * The claim half of `checkMirrorBytes`, for callers that can start it before the bytes arrive (so
 * the chain lookup overlaps the download). Never throws: null means the lookup failed, which
 * `outcomeOf`'s callers treat as `lookup-failed`.
 */
export async function lookupAuthorClaim(
  reader: ClaimReader | null,
  args: { fileAnchor: string; lenses: readonly string[]; uri: string },
  timeoutMs = 20_000,
): Promise<AuthorClaim | null> {
  if (!reader) return null;
  try {
    return await withTimeout(
      readAuthorClaim(reader, { fileAnchor: args.fileAnchor, lenses: args.lenses, uri: args.uri }),
      timeoutMs,
      "The fingerprint lookup timed out.",
    );
  } catch (e) {
    console.warn("Fingerprint lookup failed", e);
    return null;
  }
}

/** Which policy a mirror URI falls under: Swarm (`bzz:`, however disguised) or plain HTTP fetches. */
export function mirrorKind(uri: string): "http" | "swarm" {
  return isSwarmUri(uri) ? "swarm" : "http";
}

/**
 * What the Explorer does with an outcome, by kind of mirror.
 *
 * DELIBERATELY ASYMMETRIC — don't "fix" this into consistency:
 * - `http` (https, ipfs, ar) fails OPEN: anything but a mismatch is shown (badged "Not checked" with
 *   the reason). Live Sepolia already holds 67 curated files whose `contentHash` is a legacy bare-`0x`
 *   keccak claim; failing closed would break them, and a legacy claim is not evidence of tampering.
 * - `swarm` fails CLOSED: only a verified copy is shown. There is no legacy Swarm content, so nothing
 *   breaks, and with no claim the person may only save the bytes from an explicit unchecked button.
 */
export function mirrorAction(
  kind: "http" | "swarm",
  outcome: CheckOutcome,
): "show" | "refuse" | "save-unchecked-only" | "nothing" {
  if (outcome === "verified") return "show";
  if (outcome === "mismatch") return "refuse";
  if (kind === "http") return "show";
  return outcome === "no-claim" ? "save-unchecked-only" : "nothing";
}

/** The gateway stopped sending for this long: give up rather than hang. Reset on every chunk. */
const STALL_MS = 30_000;

export type SwarmFetchOptions = {
  origin?: string;
  allowLocalHttp?: boolean;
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

/**
 * Fetch a public root through the build's Bee gateway: when the person opens a file whose publisher
 * recorded a fingerprint (then checked), or when they ask for an unchecked save. The gateway chooses
 * the bytes, never the filename, the content type or a redirect target.
 */
export async function fetchSwarmBytes(uri: string, options: SwarmFetchOptions = {}): Promise<Uint8Array> {
  const { fetchImpl = globalThis.fetch, signal, stallMs = STALL_MS } = options;
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  const base = swarmGatewayOrigin(
    "origin" in options ? options.origin : ENV_GATEWAY,
    options.allowLocalHttp ?? ENV_ALLOW_LOCAL_HTTP,
  );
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
