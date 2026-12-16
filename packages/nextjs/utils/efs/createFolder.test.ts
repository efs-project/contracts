import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAbiParameters, encodeAbiParameters, encodeEventTopics, parseAbiItem, zeroAddress } from "viem";

// createFolder.ts imports a sibling type without a file extension (as the app does);
// resolve those the way uploadOnchainFile.test.ts does.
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
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
      }
      throw e;
    }
  },
});

const { createFolder, FolderHiddenError } = await import("../../lib/efs/createFolder.ts");

const uid = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, "0")}`;
const zero = uid(0);
const account = `0x${"a".repeat(40)}` as const;
const stranger = `0x${"b".repeat(40)}` as const;
const parentAnchorUID = uid(4);
const anchorSchemaUID = uid(11);
const dataSchemaUID = uid(12);
const tagSchemaUID = uid(15);
const existingFolderUID = uid(77);

const attestedEvent = parseAbiItem(
  "event Attested(address indexed recipient, address indexed attester, bytes32 uid, bytes32 indexed schemaUID)",
);

type AttestRequest = {
  schema: `0x${string}`;
  data: { recipient: `0x${string}`; revocable: boolean; refUID: `0x${string}`; data: `0x${string}` };
};

/**
 * A tiny chain: one name slot under the parent, and a set of accounts whose
 * visibility TAG on the folder is active. `attest` applies each write to it.
 */
function makeChain(opts: {
  anchor?: `0x${string}`;
  taggedBy?: `0x${string}`[];
  rejectTag?: boolean;
  revertTag?: boolean;
  failLookup?: boolean;
}) {
  const state = { anchor: opts.anchor ?? zero, taggedBy: new Set(opts.taggedBy ?? []) };
  const sent: AttestRequest[] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 200;
  const attest = async ({ args }: { functionName: "attest"; args: readonly unknown[] }) => {
    const request = args[0] as AttestRequest;
    const isTag = request.schema === tagSchemaUID;
    if (isTag && opts.rejectTag) throw new Error("User rejected the request.");
    sent.push(request);
    const hash = uid(9000 + sent.length);
    const minted = uid(nextUID++);
    const reverted = isTag && opts.revertTag;
    if (!reverted) {
      if (isTag) state.taggedBy.add(account);
      else state.anchor = minted;
    }
    receipts.set(hash, {
      status: reverted ? "reverted" : "success",
      logs: reverted
        ? []
        : [
            {
              data: encodeAbiParameters([{ type: "bytes32", name: "uid" }], [minted]),
              topics: encodeEventTopics({
                abi: [attestedEvent],
                eventName: "Attested",
                args: { recipient: zeroAddress, attester: account, schemaUID: request.schema },
              }),
            },
          ],
    });
    return hash;
  };
  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      if (functionName === "resolveAnchor") {
        if (opts.failLookup) throw new Error("rpc down");
        assert.deepEqual(args, [parentAnchorUID, "photos", zero]);
        return state.anchor;
      }
      if (functionName === "isActiveEdge") {
        assert.deepEqual(args.slice(1), [state.anchor, dataSchemaUID, tagSchemaUID]);
        return state.taggedBy.has(args[0] as `0x${string}`);
      }
      throw new Error(`unexpected read: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => receipts.get(hash),
  };
  const run = () =>
    createFolder({
      name: "photos",
      parentAnchorUID,
      anchorParent: { refUID: parentAnchorUID, recipient: zeroAddress },
      account,
      publicClient: publicClient as never,
      attest: attest as never,
      indexerAddress: `0x${"1".repeat(40)}`,
      indexerAbi: [],
      edgeResolverAddress: `0x${"2".repeat(40)}`,
      edgeResolverAbi: [],
      anchorSchemaUID,
      tagSchemaUID,
      dataSchemaUID,
    });
  return { run, sent, state };
}

const isVisibilityTagOn = (request: AttestRequest, folder: `0x${string}`) => {
  const [definition, weight] = decodeAbiParameters([{ type: "bytes32" }, { type: "int256" }], request.data.data);
  return (
    request.schema === tagSchemaUID &&
    request.data.refUID === folder &&
    request.data.revocable === true &&
    definition === dataSchemaUID &&
    weight === 1n
  );
};

test("a new name writes the folder anchor, then this account's visibility tag", async () => {
  const { run, sent, state } = makeChain({});
  const outcome = await run();
  assert.equal(outcome.kind, "created");
  assert.equal(outcome.anchorUID, state.anchor);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].schema, anchorSchemaUID);
  assert.equal(sent[0].data.refUID, parentAnchorUID);
  assert.equal(sent[0].data.revocable, false);
  assert.deepEqual(decodeAbiParameters([{ type: "string" }, { type: "bytes32" }], sent[0].data.data), ["photos", zero]);
  assert.ok(isVisibilityTagOn(sent[1], outcome.anchorUID));
});

test("an existing name this account does not show gets the missing visibility tag, and only that", async () => {
  // The cases behind the bug: the account deleted the folder (its tag is revoked), an
  // earlier attempt created the anchor but the tag was rejected, or another account
  // made the name first. Before the fix: zero writes and "Folder created successfully."
  for (const taggedBy of [[], [stranger]]) {
    const { run, sent, state } = makeChain({ anchor: existingFolderUID, taggedBy });
    const outcome = await run();
    assert.deepEqual(outcome, { kind: "shown", anchorUID: existingFolderUID });
    assert.equal(sent.length, 1);
    assert.ok(isVisibilityTagOn(sent[0], existingFolderUID));
    assert.ok(state.taggedBy.has(account), "the account's listing now includes the folder");
  }
});

test("an existing name this account already shows writes nothing and says so", async () => {
  const { run, sent } = makeChain({ anchor: existingFolderUID, taggedBy: [account] });
  assert.deepEqual(await run(), { kind: "exists", anchorUID: existingFolderUID });
  assert.equal(sent.length, 0);
});

test("a visibility tag that does not land is an error, never a success", async () => {
  for (const failure of [{ rejectTag: true }, { revertTag: true }]) {
    // New folder: the anchor landed, the tag did not.
    const fresh = makeChain(failure);
    await assert.rejects(fresh.run(), (e: unknown) => {
      assert.ok(e instanceof FolderHiddenError);
      assert.equal(e.anchorCreated, true);
      assert.equal(e.anchorUID, fresh.state.anchor);
      assert.match(e.message, /was created, but .* still hidden\. Add the folder again/);
      return true;
    });
    assert.equal(fresh.state.taggedBy.has(account), false);

    // Existing folder: nothing landed.
    const existing = makeChain({ anchor: existingFolderUID, ...failure });
    await assert.rejects(existing.run(), (e: unknown) => {
      assert.ok(e instanceof FolderHiddenError);
      assert.equal(e.anchorCreated, false);
      assert.match(e.message, /already exists, but .* still hidden/);
      return true;
    });
  }
});

test("adding the folder again after a failed tag repairs it with one transaction", async () => {
  const first = makeChain({ rejectTag: true });
  await assert.rejects(first.run(), FolderHiddenError);
  const retry = makeChain({ anchor: first.state.anchor });
  const outcome = await retry.run();
  assert.equal(outcome.kind, "shown");
  assert.equal(retry.sent.length, 1);
});

test("a failed name lookup stops before any write", async () => {
  const { run, sent } = makeChain({ failLookup: true });
  await assert.rejects(run(), /rpc down/);
  assert.equal(sent.length, 0);
});
