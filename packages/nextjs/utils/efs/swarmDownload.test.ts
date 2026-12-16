import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

type ResolveHookContext = { parentURL?: string };
type ResolveHookResult = { url: string; shortCircuit?: boolean };
type NextResolve = (specifier: string, context: ResolveHookContext) => ResolveHookResult;
type ModuleWithRegisterHooks = {
  registerHooks(hooks: {
    resolve: (specifier: string, context: ResolveHookContext, nextResolve: NextResolve) => ResolveHookResult;
  }): void;
};

const { registerHooks } = (await import("node:module")) as unknown as ModuleWithRegisterHooks;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("~~/")) {
      return { url: new URL(`../../${specifier.slice(3)}.ts`, import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const policy = await import("./swarmDownload.ts");
const { fetchSwarmBytes, mirrorDisplay, isSwarmUri, readAuthorClaim, checkClaim, readableClaim } = policy;
type ClaimReader = import("./swarmDownload.ts").ClaimReader;

const ref = "ab".repeat(32);
const uri = `bzz://${ref}/`;
const origin = "https://bee.example";

test("only the current view's Swarm choice is offered; an unopenable one is 'unsupported'", () => {
  const scope = policy.swarmReadScope(1, "router", "anchor", ["docs", "file"], ["Alice", "Bob"]);
  assert.equal(policy.currentSwarmSelection({ uri, scope }, scope), uri);
  assert.equal(policy.currentSwarmSelection({ uri: uri.slice(0, -1), scope }, scope), uri.slice(0, -1));
  assert.equal(policy.currentSwarmSelection({ uri: null, scope }, scope), "unsupported");
  assert.equal(policy.currentSwarmSelection({ uri: uri + "secret", scope }, scope), "unsupported");
  assert.equal(policy.currentSwarmSelection(undefined, scope), null);
  for (const other of [
    policy.swarmReadScope(2, "router", "anchor", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "replacement", "anchor", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "different", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "anchor", ["other", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "anchor", ["docs", "file"], ["Bob", "Alice"]),
  ])
    assert.equal(policy.currentSwarmSelection({ uri, scope }, other), null);
});

test("the gateway must be a bare HTTPS origin; unset and invalid are told apart", () => {
  assert.equal(policy.swarmGatewayOrigin(origin), origin);
  assert.equal(policy.swarmGatewayOrigin(origin + "/"), origin);
  for (const bad of [
    undefined,
    "",
    "http://bee.example",
    "https://user:pass@bee.example",
    origin + "/api",
    origin + "?t=1",
    origin + "#policy",
    "not a url",
  ])
    assert.equal(policy.swarmGatewayOrigin(bad), null);
  assert.equal(policy.swarmGatewayStatus(undefined), "unset");
  assert.equal(policy.swarmGatewayStatus(origin + "/api"), "invalid");
  assert.equal(policy.swarmGatewayStatus(origin), origin);
});

test("the gateway is normalised; plain http only for localhost, and only when opted in", () => {
  assert.equal(
    policy.swarmGatewayOrigin("https://API.Gateway.EthSwarm.org:443/", false),
    "https://api.gateway.ethswarm.org",
  );
  assert.equal(policy.swarmGatewayOrigin("  https://bee.example  ", false), origin);
  assert.equal(policy.swarmGatewayOrigin("https://bee.example:8443", false), "https://bee.example:8443");
  for (const local of ["http://localhost:1633", "http://127.0.0.1:1633/", "http://[::1]:1633"]) {
    assert.equal(policy.swarmGatewayOrigin(local, false), null, local);
    assert.equal(policy.swarmGatewayOrigin(local, true), new URL(local).origin, local);
  }
  for (const remote of ["http://bee.example", "http://192.168.1.5:1633", "http://localhost.evil.example"])
    assert.equal(policy.swarmGatewayOrigin(remote, true), null, remote);
  assert.equal(policy.swarmGatewayStatus("http://localhost:1633", false), "invalid");
  assert.equal(policy.swarmGatewayStatus("   ", false), "unset");
  assert.equal(policy.swarmGatewayUrl(uri, origin, false), `${origin}/bzz/${ref}/`);
  assert.equal(policy.swarmGatewayUrl(`bzz://${ref}/x`, origin, false), null);
  assert.equal(policy.swarmGatewayUrl(uri, "", false), null);
});

test("the Explorer writes only public Swarm roots, and never a key-shaped or disguised URI", () => {
  assert.equal(policy.mirrorWriteProblem(uri), null);
  assert.equal(policy.mirrorWriteProblem(`bzz://${ref}`), null);
  assert.equal(policy.mirrorWriteProblem("https://example.com/kite.txt"), null);
  for (const bad of [
    `bzz://${"cd".repeat(64)}/`,
    `https://gateway.example/bzz/${"cd".repeat(64)}/`,
    `ipfs://x${"cd".repeat(64)}`,
    `bzz://${ref}/entry`,
    "bzz://example.eth/",
    `bzz://${ref.toUpperCase()}/`,
    `"bzz://${ref}/`,
    `bzz://${ref}/\u200b`,
  ])
    assert.ok(policy.mirrorWriteProblem(bad), JSON.stringify(bad));
});

test("key-shaped and unopenable Swarm links are hidden however they are disguised", () => {
  const key = "cd".repeat(64); // 128 hex: an encrypted reference carries its key
  for (const value of [
    `bzz://${key}`,
    ` BZZ://${key} `,
    `bzz-raw://${key}`,
    `swarm://${key}`,
    `"bzz://${key}`,
    `\\bzz://${key}`,
    `\u0000bzz://${key}`,
    `​bzz://${key}`,
    `‮bzz://${key}`,
    `https://gateway.example/bzz/${key}/`,
    `https://gateway.example/bzz/${key.slice(0, 64)}​${key.slice(64)}/`,
    `bzz://${ref}/entry`,
    `bzz://${ref}\n`,
    "bzz://example.eth",
    `bzz://${ref.toUpperCase()}`,
  ]) {
    const shown = mirrorDisplay(value);
    assert.equal(shown.hidden, true, JSON.stringify(value));
    assert.ok(!shown.label.includes(ref) && !shown.label.includes(key.slice(0, 32)), JSON.stringify(value));
  }
  assert.deepEqual(mirrorDisplay(uri), { label: uri, hidden: false, swarm: true });
  assert.deepEqual(mirrorDisplay("ipfs://example"), { label: "ipfs://example", hidden: false, swarm: false });
  assert.equal(isSwarmUri(`​ BZZ://${ref}`), true);
  assert.equal(isSwarmUri(`https://bee.example/bzz/${ref}/`), false);
});

test("a user-initiated download uses only the explicit Bee origin, uncached and cancellable", async () => {
  let requests = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    requests++;
    assert.equal(String(url), `https://bee.example/bzz/${ref}/`);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.referrerPolicy, "no-referrer");
    assert.equal(init?.cache, "no-store");
    assert.ok(init?.signal instanceof AbortSignal);
    return new Response("<b>unverified</b>", { headers: { "content-type": "text/html" } });
  };
  const bytes = await fetchSwarmBytes(uri, { origin, fetchImpl });
  assert.equal(requests, 1);
  assert.equal(new TextDecoder().decode(bytes), "<b>unverified</b>");
  assert.equal(bytes.byteLength, bytes.buffer.byteLength, "returns a right-sized copy, not the growth buffer");
  await assert.rejects(fetchSwarmBytes(uri, { origin: "", fetchImpl }), /isn't set up/);
  await assert.rejects(fetchSwarmBytes(uri, { origin: "http://127.0.0.1:1633", fetchImpl }), /isn't set up/);
  const local = await fetchSwarmBytes(uri, {
    origin: "http://127.0.0.1:1633",
    allowLocalHttp: true,
    fetchImpl: async url => {
      assert.equal(String(url), `http://127.0.0.1:1633/bzz/${ref}/`);
      return new Response("local");
    },
  });
  assert.equal(new TextDecoder().decode(local), "local");
  await assert.rejects(fetchSwarmBytes(`bzz://${ref}${ref}`, { origin, fetchImpl }));
  assert.equal(requests, 1);
});

test("download refuses a failed response and bounds the actual stream, not just Content-Length", async () => {
  await assert.rejects(
    fetchSwarmBytes(uri, { origin, fetchImpl: async () => new Response(null, { status: 404 }) }),
    /HTTP 404/,
  );
  await assert.rejects(
    fetchSwarmBytes(uri, {
      origin,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    }),
    /Couldn't reach bee\.example/,
  );
  for (const headers of [{}, { "Content-Length": "1" }, { "Content-Length": "16777217" }]) {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    await assert.rejects(
      fetchSwarmBytes(uri, {
        origin,
        fetchImpl: async () => new Response(stream, { headers: headers as HeadersInit }),
      }),
      /larger than 16 MiB/,
    );
    assert.equal(cancelled, true);
  }
});

/** A body that sends one chunk and then never another. */
function stallingResponse() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
    }),
  );
}

test("a body that stalls is refused, never returned cut short", async () => {
  await assert.rejects(
    fetchSwarmBytes(uri, { origin, stallMs: 50, fetchImpl: async () => stallingResponse() }),
    /stopped sending/,
  );
});

test("cancelling a download rejects with SwarmDownloadCancelled, not partial bytes", async () => {
  const controller = new AbortController();
  const pending = fetchSwarmBytes(uri, {
    origin,
    signal: controller.signal,
    fetchImpl: async () => stallingResponse(),
  });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, policy.SwarmDownloadCancelled);
  await assert.rejects(
    fetchSwarmBytes(uri, { origin, signal: AbortSignal.abort(), fetchImpl: async () => stallingResponse() }),
    policy.SwarmDownloadCancelled,
  );
});

// ── Claim lookup: the hash checked must be the winning author's own claim. ──

const ZERO = `0x${"0".repeat(64)}`;
const DATA_SCHEMA = "0xda7a";
const PROPERTY_SCHEMA = "0x9909";
const ANCHOR = "0xf11e";
const KITE = new TextEncoder().encode("A paper kite crosses a blue sky.");
// Computed independently of the module under test.
const KITE_DIGEST = createHash("sha256").update(KITE).digest("hex");
const KITE_HASH = `f1220${KITE_DIGEST}`;

/** RFC 4648 base32, lowercase, unpadded — written here, not shared with the decoder. */
function base32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  while (bits.length % 5) bits += "0";
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += alphabet[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
const KITE_HASH_B32 = "b" + base32(Uint8Array.from(Buffer.from(`1220${KITE_DIGEST}`, "hex")));

/** `mirrors` are the author's raw mirror entries in write order; `revoked` indexes into them. */
type Author = { data?: string; mirrors?: string[]; revoked?: number[]; hashUID?: string };

function fakeReader(
  authors: Record<string, Author>,
  properties: Record<string, { schema: string; value: string }> = {},
  calls: string[] = [],
): ClaimReader {
  const dataOf = (attester: string) => authors[attester]?.data ?? ZERO;
  return {
    dataSchema: DATA_SCHEMA,
    propertySchema: PROPERTY_SCHEMA,
    async pinTarget(anchor, attester, schema) {
      calls.push(`pin:${anchor}:${attester}`);
      if (anchor === ANCHOR && schema === DATA_SCHEMA) return dataOf(attester);
      if (anchor === `key:${dataOf(attester)}` && schema === PROPERTY_SCHEMA) return authors[attester]?.hashUID ?? ZERO;
      return ZERO;
    },
    async resolveAnchor(parent, name, schema) {
      assert.equal(name, "contentHash");
      assert.equal(schema, PROPERTY_SCHEMA);
      const anyHash = Object.values(authors).some(a => a.data === parent && a.hashUID);
      return anyHash ? `key:${parent}` : ZERO;
    },
    async mirrorCount(dataUID, attester) {
      const author = authors[attester];
      return author?.data === dataUID ? (author.mirrors?.length ?? 0) : 0;
    },
    // Like EFSFileView.getDataMirrors: a physical window of raw entries, revoked ones dropped.
    async lensMirrorUris(dataUID, attester, start, length) {
      calls.push(`mirrors:${attester}:${start}`);
      const author = authors[attester];
      if (author?.data !== dataUID) return [];
      return (author.mirrors ?? [])
        .map((m, i) => ({ m, i }))
        .slice(start, start + length)
        .filter(({ i }) => !author.revoked?.includes(i))
        .map(({ m }) => m);
    },
    async property(uid) {
      const p = properties[uid];
      assert.ok(p, `unexpected property read ${uid}`);
      return p;
    },
  };
}

test("checks the first lens with a placement, and only that author's hash claim", async () => {
  const calls: string[] = [];
  const reader = fakeReader(
    {
      alice: { data: "0xd1", mirrors: [uri], hashUID: "0xa11ce" },
      bob: { data: "0xd1", mirrors: [uri], hashUID: "0xb0b" },
    },
    {
      "0xa11ce": { schema: PROPERTY_SCHEMA, value: KITE_HASH },
      "0xb0b": { schema: PROPERTY_SCHEMA, value: `f1220${"00".repeat(32)}` },
    },
    calls,
  );
  const claim = await readAuthorClaim(reader, { fileAnchor: ANCHOR, lenses: ["carol", "alice", "bob"], uri });
  assert.deepEqual(claim, { kind: "claim", attester: "alice", dataUID: "0xd1", contentHash: KITE_HASH });
  assert.ok(!calls.some(c => c.includes("bob")), "a lower lens is never consulted once one wins");
  assert.equal(checkClaim(KITE, claim), "verified");
  assert.equal(checkClaim(new TextEncoder().encode("tampered"), claim), "mismatch");
});

test("a selection the winning author doesn't actively mirror is stale, not checked against anyone", async () => {
  // Alice wins the placement, but the Swarm mirror is Bob's: a foreign mirror on Alice's DATA.
  const reader = fakeReader(
    {
      alice: { data: "0xd1", mirrors: ["https://example.com/kite.txt"], hashUID: "0xa11ce" },
      bob: { data: "0xd1", mirrors: [uri] },
    },
    { "0xa11ce": { schema: PROPERTY_SCHEMA, value: KITE_HASH } },
  );
  for (const lenses of [["alice", "bob"], ["carol"], []])
    assert.deepEqual(await readAuthorClaim(reader, { fileAnchor: ANCHOR, lenses, uri }), { kind: "stale" });
  assert.deepEqual(await readAuthorClaim(reader, { fileAnchor: ANCHOR, lenses: ["bob"], uri: `bzz://${ref}${ref}` }), {
    kind: "stale",
  });

  const revoked = fakeReader({ alice: { data: "0xd1", mirrors: [uri], revoked: [0] } });
  assert.deepEqual(await readAuthorClaim(revoked, { fileAnchor: ANCHOR, lenses: ["alice"], uri }), { kind: "stale" });
});

test("searches the same newest-500 window the router scans", async () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `https://example.com/${i}`);
  // The router's pick is the author's newest entry, behind 1,000 older ones.
  const newest = fakeReader({ alice: { data: "0xd1", mirrors: [...filler(1000), uri] } });
  assert.deepEqual(await readAuthorClaim(newest, { fileAnchor: ANCHOR, lenses: ["alice"], uri }), {
    kind: "no-claim",
    attester: "alice",
    dataUID: "0xd1",
  });
  // An entry the router can't see (older than its newest 500) is refused, not checked.
  const tooOld = fakeReader({ alice: { data: "0xd1", mirrors: [uri, ...filler(500)] } });
  assert.deepEqual(await readAuthorClaim(tooOld, { fileAnchor: ANCHOR, lenses: ["alice"], uri }), { kind: "stale" });
  // Exactly 500 back is still inside the window.
  const edge = fakeReader({ alice: { data: "0xd1", mirrors: [uri, ...filler(499)] } });
  assert.equal((await readAuthorClaim(edge, { fileAnchor: ANCHOR, lenses: ["alice"], uri })).kind, "no-claim");
});

test("the same author-claim check covers an HTTPS gateway mirror (tier a)", async () => {
  const https = `https://api.gateway.ethswarm.org/bzz/${ref}/`;
  const reader = fakeReader(
    { alice: { data: "0xd1", mirrors: [https], hashUID: "0xa11ce" } },
    { "0xa11ce": { schema: PROPERTY_SCHEMA, value: KITE_HASH } },
  );
  const claim = await readAuthorClaim(reader, { fileAnchor: ANCHOR, lenses: ["alice"], uri: https });
  assert.equal(checkClaim(KITE, claim), "verified");
  assert.equal(checkClaim(new TextEncoder().encode("lying gateway"), claim), "mismatch");
});

test("a base32 claim (accepted on read by specs/10) is checked like the base16 one", async () => {
  assert.equal(readableClaim(KITE_HASH_B32), KITE_HASH);
  const reader = fakeReader(
    { alice: { data: "0xd1", mirrors: [uri], hashUID: "0xa11ce" } },
    { "0xa11ce": { schema: PROPERTY_SCHEMA, value: KITE_HASH_B32 } },
  );
  const claim = await readAuthorClaim(reader, { fileAnchor: ANCHOR, lenses: ["alice"], uri });
  assert.equal(claim.kind, "claim");
  assert.equal(checkClaim(KITE, claim), "verified");
  assert.equal(checkClaim(new TextEncoder().encode("tampered"), claim), "mismatch");
});

test("no claim is unchecked; a claim this Explorer can't read fails closed, never verifies", async () => {
  const noKey = fakeReader({ alice: { data: "0xd1", mirrors: [uri] } });
  const none = await readAuthorClaim(noKey, { fileAnchor: ANCHOR, lenses: ["alice"], uri });
  assert.equal(none.kind, "no-claim");
  assert.equal(checkClaim(KITE, none), "unverified");

  // Bob bound a hash on the same DATA, Alice didn't: Alice has no claim.
  const otherOnly = fakeReader(
    { alice: { data: "0xd1", mirrors: [uri] }, bob: { data: "0xd1", hashUID: "0xb0b" } },
    { "0xb0b": { schema: PROPERTY_SCHEMA, value: KITE_HASH } },
  );
  assert.equal((await readAuthorClaim(otherOnly, { fileAnchor: ANCHOR, lenses: ["alice"], uri })).kind, "no-claim");

  for (const value of [
    `0x${KITE_DIGEST}`, // bare digest: algorithm-ambiguous (specs/10 §1)
    KITE_HASH.toUpperCase(), // not the one canonical spelling
    ` ${KITE_HASH}`,
    KITE_HASH_B32.toUpperCase(),
    KITE_HASH_B32 + "a", // trailing bits: not the unpadded spelling
    `f1320${KITE_DIGEST}`, // an unknown hash function
    "",
  ]) {
    const reader = fakeReader(
      { alice: { data: "0xd1", mirrors: [uri], hashUID: "0xa11ce" } },
      { "0xa11ce": { schema: PROPERTY_SCHEMA, value } },
    );
    const claim = await readAuthorClaim(reader, { fileAnchor: ANCHOR, lenses: ["alice"], uri });
    assert.equal(claim.kind, "unsupported-claim", value);
    assert.equal(checkClaim(KITE, claim), "unverified");
  }

  const wrongSchema = fakeReader(
    { alice: { data: "0xd1", mirrors: [uri], hashUID: "0xa11ce" } },
    { "0xa11ce": { schema: "0xother", value: KITE_HASH } },
  );
  assert.equal(
    (await readAuthorClaim(wrongSchema, { fileAnchor: ANCHOR, lenses: ["alice"], uri })).kind,
    "unsupported-claim",
  );
});

// ── One shared check for every scheme, and the deliberate fail-open / fail-closed split. ──

const { checkMirrorBytes, mirrorAction } = policy;
const { keccak256 } = await import("viem");

const SCHEMES = [
  { name: "https", kind: "http" as const, uri: `https://api.gateway.ethswarm.org/bzz/${ref}/` },
  { name: "ipfs", kind: "http" as const, uri: "ipfs://bafkreia3xkfzanlhcgowbhuvtxgaeaxk6ix5uw5n5xbx3gnsywvdgd4ixm" },
  { name: "ar", kind: "http" as const, uri: "ar://Q0b9lXgk8v3Y5wq3Wq7zU0c0o6vJ4m1kQx9v0d4mYxE" },
  { name: "bzz", kind: "swarm" as const, uri },
];

function readerFor(scheme: string, value: string | null) {
  return fakeReader(
    { alice: { data: "0xd1", mirrors: [scheme], ...(value === null ? {} : { hashUID: "0xa11ce" }) } },
    value === null ? {} : { "0xa11ce": { schema: PROPERTY_SCHEMA, value } },
  );
}

for (const s of SCHEMES) {
  test(`${s.name}: verified shows, a mismatch is refused, and no or unreadable claims follow the ${s.kind} policy`, async () => {
    const at = (value: string | null, bytes = KITE) =>
      checkMirrorBytes(readerFor(s.uri, value), { fileAnchor: ANCHOR, lenses: ["alice"], uri: s.uri, bytes });

    assert.equal(await at(KITE_HASH), "verified");
    assert.equal(mirrorAction(s.kind, "verified"), "show");

    assert.equal(await at(KITE_HASH, new TextEncoder().encode("tampered")), "mismatch");
    assert.equal(mirrorAction(s.kind, "mismatch"), "refuse");

    assert.equal(await at(null), "no-claim");
    assert.equal(await at(`f1320${KITE_DIGEST}`), "unreadable-claim");
    if (s.kind === "http") {
      assert.equal(mirrorAction(s.kind, "no-claim"), "show");
      assert.equal(mirrorAction(s.kind, "unreadable-claim"), "show");
      assert.equal(mirrorAction(s.kind, "lookup-failed"), "show");
    } else {
      assert.equal(mirrorAction(s.kind, "no-claim"), "save-unchecked-only");
      assert.equal(mirrorAction(s.kind, "unreadable-claim"), "nothing");
      assert.equal(mirrorAction(s.kind, "lookup-failed"), "nothing");
    }
  });
}

test("legacy: the curated files' bare 0x keccak claim is 'not checked', never a mismatch, and stays previewable", async () => {
  // The shape the 67 live Sepolia curated files carry: "0x" + keccak256(file bytes), no multihash prefix.
  const legacy = keccak256(KITE);
  assert.match(legacy, /^0x[0-9a-f]{64}$/);
  for (const s of SCHEMES.filter(x => x.kind === "http")) {
    const outcome = await checkMirrorBytes(readerFor(s.uri, legacy), {
      fileAnchor: ANCHOR,
      lenses: ["alice"],
      uri: s.uri,
      bytes: KITE,
    });
    assert.equal(outcome, "unreadable-claim", s.name);
    assert.equal(mirrorAction("http", outcome), "show", s.name);
  }
  // Even bytes the legacy digest doesn't describe aren't called tampered: the claim can't be read.
  assert.equal(
    await checkMirrorBytes(readerFor(SCHEMES[0].uri, legacy), {
      fileAnchor: ANCHOR,
      lenses: ["alice"],
      uri: SCHEMES[0].uri,
      bytes: new TextEncoder().encode("other bytes"),
    }),
    "unreadable-claim",
  );
});

test("a missing reader or a failing lookup is 'lookup-failed', which only Swarm treats as nothing to show", async () => {
  const args = { fileAnchor: ANCHOR, lenses: ["alice"], uri: SCHEMES[0].uri, bytes: KITE };
  assert.equal(await checkMirrorBytes(null, args), "lookup-failed");
  const broken = {
    ...readerFor(SCHEMES[0].uri, KITE_HASH),
    pinTarget: async () => Promise.reject(new Error("rpc down")),
  };
  assert.equal(await checkMirrorBytes(broken, args), "lookup-failed");
  const hung = { ...readerFor(SCHEMES[0].uri, KITE_HASH), pinTarget: () => new Promise<string>(() => {}) };
  assert.equal(await checkMirrorBytes(hung, args, 30), "lookup-failed");
  assert.equal(mirrorAction("http", "lookup-failed"), "show");
  assert.equal(mirrorAction("swarm", "lookup-failed"), "nothing");
});

test("mirrorKind sends Swarm links (however disguised) to the fail-closed policy, everything else to http", () => {
  for (const s of SCHEMES) assert.equal(policy.mirrorKind(s.uri), s.kind, s.name);
  assert.equal(policy.mirrorKind(`​ BZZ://${ref}/`), "swarm");
  assert.equal(policy.mirrorKind(`https://api.gateway.ethswarm.org/bzz/${ref}/`), "http");
});

// ── The shared key rule (sdk containsSwarmKey, ADR-0022; vectors from sdk PR #12). ──

{
  const { containsSwarmKey, mirrorDisplay: display, mirrorWriteProblem: writeProblem } = policy;
  const REF = "ab".repeat(32);
  const KEY = "cd".repeat(32);
  const hexBytes = (hex: string) => hex.replace(/(..)/g, "%$1"); // 64 binary bytes, escaped
  const percentEscape = (s: string) => [...s].map(c => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
  const fullWidth = (s: string) => [...s].map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join("");

  const KEYS = [
    `bzz://${REF}${KEY}`,
    `bzz://${REF}${KEY}/file`,
    `bzz://0x${REF}${KEY}`,
    `bzz://${REF.toUpperCase()}${KEY}`,
    `bzz://x.${REF}${KEY}.eth/`,
    `bzz://${REF}-${KEY}/`,
    `bzz-raw://${REF}${KEY}`,
    `swarm://${REF}${KEY}`,
    `https://api.gateway.ethswarm.org/bzz/${REF}${KEY}/`,
    `https://gw.example/bytes/${REF}${KEY}`,
    `https://gw.example/bzz/${REF}%63%64%63%64${KEY.slice(4)}/`,
    `https://${REF}${KEY}.bzz.limo/`,
    `https://gw.example/read?ref=${REF}${KEY}`,
    `https://gw.example/feeds/${REF}${KEY}`,
    `https://x.example/sha512/${KEY}${KEY}`, // deliberately broad
    // A URL parser deletes tab/LF/CR, so these are fetched as …/bzz/<128 hex>/.
    `https://gw.example/bzz/${REF}\n${KEY}/`,
    `https://gw.example/bzz/${REF}\t${KEY}/`,
    `https://gw.example/bzz/${REF}\r\n${KEY}/`,
    // The key as its 64 raw bytes (not UTF-8 text): each escape counts as two hex digits.
    `https://gw.example/bzz/${hexBytes(REF + KEY)}/`,
    // A non-ASCII character between the halves joins them (it is no separator).
    `https://gw.example/bzz/${REF}%C3%A9${KEY}/`,
    // Double encoding decodes once to `%61…` text: two hex digits per character.
    `https://gw.example/bzz/${encodeURIComponent(percentEscape(REF + KEY))}/`,
    // Full-width hex in a host label: IDNA maps it to ASCII hex.
    `https://${fullWidth(REF + KEY)}.gw.example/`,
    // A fully escaped key, with or without a malformed escape nearby.
    ...["", "a%zz", "%", "%G1"].map(tail => `https://gw.example/bzz/${percentEscape(REF + KEY)}/${tail}`),
  ];
  const NOT_KEYS = [
    `bzz://${REF}/`,
    `https://bee.example/bzz/${REF}/`,
    `https://x.example/${REF}/${KEY}`,
    `data:,${REF}${KEY}`,
    // Escaped Unicode whitespace splits tokens exactly as decodeURIComponent would.
    `https://gw.example/bzz/${REF}%C2%A0${KEY}/`,
    // An escaped non-ASCII name is not hex, even beside a malformed escape.
    ...["", "a%zz"].map(tail => `https://gw.example/docs/${encodeURIComponent("日本語のファイル名".repeat(6))}${tail}`),
  ];

  test("containsSwarmKey matches the SDK rule on the shared vectors", () => {
    for (const uri of KEYS) assert.equal(containsSwarmKey(uri), true, JSON.stringify(uri));
    for (const uri of NOT_KEYS) assert.equal(containsSwarmKey(uri), false, JSON.stringify(uri));
  });

  test("a key-bearing mirror is never shown, linked or written; a public one is", () => {
    for (const uri of KEYS) {
      const shown = display(uri);
      assert.equal(shown.hidden, true, JSON.stringify(uri));
      assert.ok(!shown.label.includes(KEY.slice(0, 16)), JSON.stringify(uri));
      assert.ok(writeProblem(uri), JSON.stringify(uri));
    }
    assert.deepEqual(display(`bzz://${REF}/`), { label: `bzz://${REF}/`, hidden: false, swarm: true });
    assert.equal(writeProblem(`bzz://${REF}/`), null);
    assert.equal(display(`data:,${REF}${KEY}`).hidden, false); // data: is the file, not a locator
  });

  test("each step of the rule is pinned: line-break join, trim, and the Explorer's stripped-copy scan", () => {
    // No scheme, so no parsed `href` form: only deleting the line break joins the halves.
    assert.equal(containsSwarmKey(`gw.example/bzz/${REF}\n${KEY}`), true);
    // The `data:` exemption applies after trimming.
    assert.equal(containsSwarmKey(` data:,${REF}${KEY}`), false);
    // A vertical tab splits a token for the SDK rule, but the Explorer also scans a copy with
    // controls stripped, so it hides and refuses this too (stricter than the SDK, never looser).
    const vt = `https://gw.example/bzz/${REF}\u000b${KEY}/`;
    assert.equal(containsSwarmKey(vt), false);
    assert.equal(display(vt).hidden, true);
    assert.ok(writeProblem(vt));
  });

  test("a mirror with a tab or line break is hidden and refused (stored ≠ fetched)", () => {
    for (const uri of ["https://gw.example/a\nb", "https://gw.example/a\tb", "ipfs://bafy\rx"]) {
      assert.equal(display(uri).hidden, true, JSON.stringify(uri));
      assert.match(writeProblem(uri) ?? "", /tab or line break/, JSON.stringify(uri));
    }
  });
}

test("lookupAuthorClaim is checkMirrorBytes without the bytes, so it can start before the download ends", async () => {
  const { lookupAuthorClaim, outcomeOf } = policy;
  const s = SCHEMES[0];
  const args = { fileAnchor: ANCHOR, lenses: ["alice"], uri: s.uri };

  const claim = await lookupAuthorClaim(readerFor(s.uri, KITE_HASH), args);
  assert.ok(claim);
  assert.equal(outcomeOf(claim, KITE), "verified");
  assert.equal(outcomeOf(claim, new TextEncoder().encode("tampered")), "mismatch");
  for (const value of [KITE_HASH, null, `f1320${KITE_DIGEST}`]) {
    const viaLookup = await lookupAuthorClaim(readerFor(s.uri, value), args);
    assert.ok(viaLookup);
    assert.equal(
      outcomeOf(viaLookup, KITE),
      await checkMirrorBytes(readerFor(s.uri, value), { ...args, bytes: KITE }),
      String(value),
    );
  }

  // Failures are null (which callers treat as "lookup-failed"), never a throw.
  assert.equal(await lookupAuthorClaim(null, args), null);
  const broken = { ...readerFor(s.uri, KITE_HASH), pinTarget: async () => Promise.reject(new Error("rpc down")) };
  assert.equal(await lookupAuthorClaim(broken, args), null);
  const hung = { ...readerFor(s.uri, KITE_HASH), pinTarget: () => new Promise<string>(() => {}) };
  assert.equal(await lookupAuthorClaim(hung, args, 30), null);
});
