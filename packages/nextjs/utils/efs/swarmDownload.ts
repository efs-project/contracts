/** Read-only Explorer support, deliberately separate from paste/write transport discovery. */
const PUBLIC_ROOT = /^bzz:\/\/([0-9a-f]{64})\/?(?![\s\S])/;
const MAX_BYTES = 16 * 1024 * 1024;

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

export function currentSwarmDownload(
  selected: SwarmSelection | undefined,
  scope: string,
  origin = process.env.NEXT_PUBLIC_SWARM_GATEWAY,
): string | null {
  if (!selected || selected.scope !== scope) return null;
  const ref = PUBLIC_ROOT.exec(selected.uri)?.[1];
  return ref && beeUrl(ref, origin) ? selected.uri : null;
}

export class SwarmDownloadOnly extends Error {
  readonly publicUri: string | null;
  constructor(uri: string) {
    super(
      "Swarm previews are unavailable. A router-selected public root can be downloaded from Mirrors when a Bee gateway is configured.",
    );
    this.publicUri = PUBLIC_ROOT.test(uri) ? uri : null;
  }
}

function beeUrl(ref: string, origin: string | undefined): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    // Accept a canonical HTTPS origin only; never pass secrets, a query or a
    // custom base path from configuration into a browser request or diagnostic.
    if (url.protocol !== "https:" || (origin !== url.origin && origin !== url.origin + "/")) return null;
    return `${url.origin}/bzz/${ref}/`;
  } catch {
    return null;
  }
}

export function swarmMirrorDetails(uri: string) {
  if (!/^bzz:/i.test(uri.trimStart())) return null;
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  // Longer references can contain a decryption key. Do not render them even as inert text or title.
  if (!ref) return { label: "Unsupported Swarm locator (redacted)", publicUri: null };
  return { label: uri, publicUri: uri };
}

/** Explicit user action only. The gateway chooses the bytes, never the filename/MIME or a redirect target. */
export async function fetchSwarmAttachment(
  uri: string,
  origin = process.env.NEXT_PUBLIC_SWARM_GATEWAY,
  fetchImpl = globalThis.fetch,
): Promise<Blob> {
  const ref = PUBLIC_ROOT.exec(uri)?.[1];
  const url = ref && beeUrl(ref, origin);
  if (!url) throw new Error("Swarm download requires a public root and a configured HTTPS Bee origin.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetchImpl(url, {
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`Bee did not return a complete file (HTTP ${response.status}).`);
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
    return new Blob([bytes.subarray(0, size)], { type: "application/octet-stream" });
  } finally {
    clearTimeout(timer);
  }
}
