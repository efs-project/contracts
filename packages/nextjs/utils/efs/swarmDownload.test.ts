import * as policy from "./swarmDownload.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const { fetchSwarmAttachment, swarmMirrorDetails } = policy;

const ref = "ab".repeat(32);
const uri = `bzz://${ref}/`;
const origin = "https://bee.example";

test("only the current router-selected public root can become a download action", () => {
  const scope = policy.swarmReadScope(1, "router", "anchor", ["docs", "file"], ["Alice", "Bob"]);
  const selected = { uri, scope };
  assert.equal(policy.currentSwarmDownload(selected, scope, origin), uri);
  assert.equal(policy.currentSwarmDownload({ uri: uri.slice(0, -1), scope }, scope, origin + "/"), uri.slice(0, -1));
  assert.equal(policy.currentSwarmDownload(undefined, scope, origin), null);
  for (const other of [
    policy.swarmReadScope(2, "router", "anchor", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "replacement", "anchor", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "different", ["docs", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "anchor", ["other", "file"], ["Alice", "Bob"]),
    policy.swarmReadScope(1, "router", "anchor", ["docs", "file"], ["Bob", "Alice"]),
  ])
    assert.equal(policy.currentSwarmDownload(selected, other, origin), null);
  for (const bad of [
    "",
    "http://bee.example",
    "https://user:pass@bee.example",
    origin + "/api",
    origin + "?t=1",
    origin + "#policy",
  ]) {
    assert.equal(policy.currentSwarmDownload(selected, scope, bad), null);
  }
  assert.equal(policy.currentSwarmDownload({ uri: uri + "secret", scope }, scope, origin), null);
  assert.equal(swarmMirrorDetails("ipfs://example"), null);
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

test("a user-initiated download uses only the explicit Bee origin and returns an inert attachment", async () => {
  let requests = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    requests++;
    assert.equal(String(url), `https://bee.example/bzz/${ref}/`);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.referrerPolicy, "no-referrer");
    return new Response("<b>unverified</b>", { headers: { "content-type": "text/html" } });
  };
  const blob = await fetchSwarmAttachment(uri, origin, fetchImpl);
  assert.equal(requests, 1);
  assert.equal(blob.type, "application/octet-stream");
  assert.equal(await blob.text(), "<b>unverified</b>");
  await assert.rejects(fetchSwarmAttachment(uri, "", fetchImpl));
  await assert.rejects(fetchSwarmAttachment(`bzz://${ref}${ref}`, origin, fetchImpl));
  assert.equal(requests, 1);
});

test("download refuses a failed response and bounds the actual stream, not just Content-Length", async () => {
  await assert.rejects(
    fetchSwarmAttachment(uri, origin, async () => new Response(null, { status: 404 })),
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
      fetchSwarmAttachment(uri, origin, async () => new Response(stream, { headers: headers as HeadersInit })),
      /16 MiB/,
    );
    assert.equal(cancelled, true);
  }
});
