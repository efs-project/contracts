import assert from "node:assert/strict";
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
const { computeContentHash } = await import("./transports.ts");
const { fetchSwarmBytes, swarmMirrorDetails, readSwarmClaim, checkSwarmBytes } = policy;
type SwarmClaimReader = import("./swarmDownload.ts").SwarmClaimReader;

const ref = "ab".repeat(32);
const uri = `bzz://${ref}/`;
const origin = "https://bee.example";

test("only the current router-selected public root becomes a download", () => {
  const scope = policy.swarmReadScope(1, "router", "anchor", ["docs", "file"], ["Alice", "Bob"]);
  const selected = { uri, scope };
  assert.equal(policy.currentSwarmSelection(selected, scope), uri);
  assert.equal(policy.currentSwarmSelection({ uri: uri.slice(0, -1), scope }, scope), uri.slice(0, -1));
  assert.equal(policy.currentSwarmSelection(undefined, scope), null);
  for (const other of [
    policy.swarmReadScope(2, "router", "anchor", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "replacement", "anchor", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "different", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "anchor", ["other", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "anchor", ["docs", "file"], ["Bob", "Alice"]),
  ])
    assert.equal(policy.currentSwarmSelection(selected, other), null);
  assert.equal(policy.currentSwarmSelection({ uri: uri + "secret", scope }, scope), null);
  assert.equal(swarmMirrorDetails("ipfs://example"), null);
});

test("the gateway must be a bare HTTPS origin", () => {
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
});

test("unsupported or key-bearing bzz locators never expose their raw values", () => {
  for (const value of [
    `bzz://${ref}${ref}`,
    ` BZZ://${ref}${ref} `,
    `bzz://${ref}/entry`,
    `bzz://${ref}\n`,
    "bzz://example.eth",
    `bzz://${ref.toUpperCase()}`,
  ]) {
    const details = swarmMirrorDetails(value);
    assert.ok(details);
    assert.equal(details.publicUri, null);
    assert.ok(!details.label.includes(ref) && !details.label.includes(value.trim()));
  }
});

test("a user-initiated download uses only the explicit Bee origin and returns the raw bytes", async () => {
  let requests = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    requests++;
    assert.equal(String(url), `https://bee.example/bzz/${ref}/`);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.referrerPolicy, "no-referrer");
    return new Response("<b>unverified</b>", { headers: { "content-type": "text/html" } });
  };
  const bytes = await fetchSwarmBytes(uri, origin, fetchImpl);
  assert.equal(requests, 1);
  assert.equal(new TextDecoder().decode(bytes), "<b>unverified</b>");
  assert.equal(bytes.byteLength, bytes.buffer.byteLength, "returns a right-sized copy, not the growth buffer");
  await assert.rejects(fetchSwarmBytes(uri, "", fetchImpl));
  await assert.rejects(fetchSwarmBytes(`bzz://${ref}${ref}`, origin, fetchImpl));
  assert.equal(requests, 1);
});

test("download refuses a failed response and bounds the actual stream, not just Content-Length", async () => {
  await assert.rejects(
    fetchSwarmBytes(uri, origin, async () => new Response(null, { status: 404 })),
    /404/,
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
      fetchSwarmBytes(uri, origin, async () => new Response(stream, { headers: headers as HeadersInit })),
      /16 MiB/,
    );
    assert.equal(cancelled, true);
  }
});

// ── Claim lookup: the hash checked must be the winning author's own claim. ──

const ZERO = `0x${"0".repeat(64)}`;
const DATA_SCHEMA = "0xda7a";
const PROPERTY_SCHEMA = "0x9909";
const ANCHOR = "0xf11e";
const KITE = new TextEncoder().encode("A paper kite crosses a blue sky.");
const KITE_HASH = computeContentHash(KITE);

type Author = { data?: string; mirrors?: string[]; hashUID?: string };

function fakeReader(
  authors: Record<string, Author>,
  properties: Record<string, { schema: string; value: string }> = {},
  calls: string[] = [],
): SwarmClaimReader {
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
    async lensMirrorUris(dataUID, attester, start, length) {
      calls.push(`mirrors:${attester}:${start}`);
      const author = authors[attester];
      if (author?.data !== dataUID) return [];
      return (author.mirrors ?? []).slice(start, start + length);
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
      "0xa11ce": { schema: PROPERTY_SCHEMA, value: KITE_HASH.toUpperCase() },
      "0xb0b": { schema: PROPERTY_SCHEMA, value: computeContentHash(new Uint8Array([1])) },
    },
    calls,
  );
  const claim = await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: ["carol", "alice", "bob"], uri });
  assert.deepEqual(claim, { kind: "claim", attester: "alice", dataUID: "0xd1", contentHash: KITE_HASH });
  assert.ok(!calls.some(c => c.includes("bob")), "a lower lens is never consulted once one wins");
  assert.equal(checkSwarmBytes(KITE, claim), "verified");
  assert.equal(checkSwarmBytes(new TextEncoder().encode("tampered"), claim), "mismatch");
});

test("a selection the winning author no longer mirrors is stale, not checked against anyone", async () => {
  // Alice wins the placement, but the Swarm mirror is Bob's: a foreign mirror on Alice's DATA.
  const reader = fakeReader(
    {
      alice: { data: "0xd1", mirrors: ["https://example.com/kite.txt"], hashUID: "0xa11ce" },
      bob: { data: "0xd1", mirrors: [uri] },
    },
    { "0xa11ce": { schema: PROPERTY_SCHEMA, value: KITE_HASH } },
  );
  assert.deepEqual(await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: ["alice", "bob"], uri }), {
    kind: "stale",
  });
  assert.deepEqual(await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: ["carol"], uri }), { kind: "stale" });
  assert.deepEqual(await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: [], uri }), { kind: "stale" });
  assert.deepEqual(await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: ["bob"], uri: `bzz://${ref}${ref}` }), {
    kind: "stale",
  });
});

test("finds the mirror on a later page, and refuses one beyond the scan limit", async () => {
  const filler = Array.from({ length: 120 }, (_, i) => `https://example.com/${i}`);
  const reader = fakeReader({ alice: { data: "0xd1", mirrors: [...filler, uri] } });
  const claim = await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: ["alice"], uri });
  assert.deepEqual(claim, { kind: "no-claim", attester: "alice", dataUID: "0xd1" });

  const beyond = fakeReader({
    alice: { data: "0xd1", mirrors: [...Array.from({ length: 1000 }, (_, i) => `https://e/${i}`), uri] },
  });
  assert.deepEqual(await readSwarmClaim(beyond, { fileAnchor: ANCHOR, lenses: ["alice"], uri }), { kind: "stale" });
});

test("no claim, or a claim this Explorer can't check, is unverified — never a mismatch", async () => {
  const noKey = fakeReader({ alice: { data: "0xd1", mirrors: [uri] } });
  const none = await readSwarmClaim(noKey, { fileAnchor: ANCHOR, lenses: ["alice"], uri });
  assert.equal(none.kind, "no-claim");
  assert.equal(checkSwarmBytes(KITE, none), "unverified");

  // Bob bound a hash on the same DATA, Alice didn't: Alice has no claim.
  const otherOnly = fakeReader(
    { alice: { data: "0xd1", mirrors: [uri] }, bob: { data: "0xd1", hashUID: "0xb0b" } },
    { "0xb0b": { schema: PROPERTY_SCHEMA, value: KITE_HASH } },
  );
  assert.equal((await readSwarmClaim(otherOnly, { fileAnchor: ANCHOR, lenses: ["alice"], uri })).kind, "no-claim");

  for (const value of [
    `0x${KITE_HASH.slice(5)}`, // bare digest: algorithm-ambiguous (specs/10 §1)
    "bciqdwurxmz3em5g6ywdl", // base32 multibase: accepted on read by specs/10, not checkable here
    "",
  ]) {
    const reader = fakeReader(
      { alice: { data: "0xd1", mirrors: [uri], hashUID: "0xa11ce" } },
      { "0xa11ce": { schema: PROPERTY_SCHEMA, value } },
    );
    const claim = await readSwarmClaim(reader, { fileAnchor: ANCHOR, lenses: ["alice"], uri });
    assert.equal(claim.kind, "unsupported-claim", value);
    assert.equal(checkSwarmBytes(KITE, claim), "unverified");
  }

  const wrongSchema = fakeReader(
    { alice: { data: "0xd1", mirrors: [uri], hashUID: "0xa11ce" } },
    { "0xa11ce": { schema: "0xother", value: KITE_HASH } },
  );
  assert.equal(
    (await readSwarmClaim(wrongSchema, { fileAnchor: ANCHOR, lenses: ["alice"], uri })).kind,
    "unsupported-claim",
  );
});
