import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAbiParameters, encodeAbiParameters, encodeEventTopics, parseAbiItem, zeroAddress } from "viem";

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

const { createExternalFileReference, uploadOnchainFile } = await import("../../lib/efs/uploadOnchainFile.ts");

const zero = `0x${"0".repeat(64)}` as const;
const account = `0x${"a".repeat(40)}` as const;
const easAddress = `0x${"e".repeat(40)}` as const;
const indexerAddress = `0x${"1".repeat(40)}` as const;
const edgeResolverAddress = `0x${"2".repeat(40)}` as const;

const rootUID = uid(1);
const transportsUID = uid(2);
const onchainTransportUID = uid(3);
const parentAnchorUID = uid(4);
const ipfsTransportUID = uid(5);

const anchorSchemaUID = uid(11);
const dataSchemaUID = uid(12);
const propertySchemaUID = uid(13);
const pinSchemaUID = uid(14);
const tagSchemaUID = uid(15);
const mirrorSchemaUID = uid(16);

const attestedEvent = parseAbiItem(
  "event Attested(address indexed recipient, address indexed attester, bytes32 uid, bytes32 indexed schemaUID)",
);

function uid(n: number): `0x${string}` {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function address(n: number): `0x${string}` {
  return `0x${n.toString(16).padStart(40, "0")}`;
}

function tx(n: number): `0x${string}` {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function attestedLog(schema: `0x${string}`, mintedUID: `0x${string}`) {
  return {
    address: easAddress,
    topics: encodeEventTopics({
      abi: [attestedEvent],
      eventName: "Attested",
      args: { recipient: zeroAddress, attester: account, schemaUID: schema },
    }),
    data: encodeAbiParameters([{ name: "uid", type: "bytes32" }], [mintedUID]),
  };
}

/** A canonical specs/10 contentHash — `f1220` + 64 lowercase hex (sha2-256). */
const CANONICAL_HASH = `f1220${"ab".repeat(32)}`;

test("createExternalFileReference batches a pasted IPFS link with metadata and no storage deploys", async () => {
  const events: string[] = [];
  const readCalls: { functionName: string; args?: readonly unknown[] }[] = [];
  const sendTransactionCalls: unknown[] = [];
  const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 600;
  let nextTx = 600;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    sendTransaction: async (args: unknown) => {
      sendTransactionCalls.push(args);
      return tx(nextTx++);
    },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      writeCalls.push(requests);
      events.push(`write:${requests.map(request => `${request.schema}:${request.data.length}`).join(",")}`);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      readCalls.push({ functionName, args });
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "ipfs") return ipfsTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await createExternalFileReference({
    name: "essay.md",
    mirrorUri: "ipfs://bafybeigdyrzt/example",
    transportName: "ipfs",
    contentType: "text/markdown",
    contentHash: CANONICAL_HASH,
    fileSize: 123n,
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    knownFileAnchorUID: null,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
    onCanCancelChange: (canCancel: boolean) => {
      events.push(`canCancel:${canCancel}`);
    },
  });

  assert.equal(sendTransactionCalls.length, 0, "pasted external links should not deploy SSTORE2 storage");
  assert.equal(writeCalls.length, 4, "external link save should use the same 4 layered multiAttest calls");
  assert.ok(
    readCalls.some(
      call => call.functionName === "resolvePath" && call.args?.[0] === transportsUID && call.args?.[1] === "ipfs",
    ),
    "should resolve /transports/ipfs before writing",
  );
  assert.equal(
    readCalls.filter(call => call.functionName === "resolveAnchor").length,
    0,
    "should trust the caller's checked-absent anchor hint and skip the duplicate pre-prompt read",
  );

  const mirrorRequest = writeCalls.flat().find(request => request.schema === mirrorSchemaUID);
  assert.ok(mirrorRequest, "expected a MIRROR multiAttest request");
  const [transportUID, uri] = decodeAbiParameters(
    [
      { name: "transport", type: "bytes32" },
      { name: "uri", type: "string" },
    ],
    mirrorRequest.data[0].data,
  );
  assert.equal(transportUID, ipfsTransportUID);
  assert.equal(uri, "ipfs://bafybeigdyrzt/example");

  const propertyValues = writeCalls
    .flat()
    .filter(request => request.schema === propertySchemaUID)
    .flatMap(request => request.data)
    .map(({ data }) => decodeAbiParameters([{ name: "value", type: "string" }], data)[0]);
  assert.deepEqual(propertyValues, ["text/markdown", CANONICAL_HASH, "123"]);

  const commitStart = events.indexOf("canCancel:false");
  const firstCommitWrite = events.findIndex(event => event === `write:${anchorSchemaUID}:1`);
  assert.ok(commitStart !== -1, "should notify the UI when app-level cancellation is no longer safe");
  assert.ok(firstCommitWrite !== -1, "expected a file-anchor commit write");
  assert.ok(commitStart < firstCommitWrite, "app-level cancellation must be disabled before commit writes are sent");
});

test("createExternalFileReference skips unknown pasted-link hash and size claims", async () => {
  const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 700;
  let nextTx = 700;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      writeCalls.push(requests);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "ipfs") return ipfsTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await createExternalFileReference({
    name: "unknown.bin",
    mirrorUri: "ipfs://bafybeigdyrzt/unknown",
    transportName: "ipfs",
    contentType: "application/octet-stream",
    contentHash: zero,
    fileSize: 0n,
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  });

  const propertyValues = writeCalls
    .flat()
    .filter(request => request.schema === propertySchemaUID)
    .flatMap(request => request.data)
    .map(({ data }) => decodeAbiParameters([{ name: "value", type: "string" }], data)[0]);
  assert.deepEqual(propertyValues, ["application/octet-stream"]);
});

test("createExternalFileReference rejects unsafe URI inputs before writing", async () => {
  const runRejectedCase = async (args: {
    mirrorUri: string;
    transportName: string;
    transportUID: `0x${string}` | null;
    message: RegExp;
  }) => {
    const readCalls: { functionName: string; args?: readonly unknown[] }[] = [];
    const sendTransactionCalls: unknown[] = [];
    const writeCalls: unknown[] = [];
    const walletClient = {
      account: { address: account },
      chain: { id: 31337 },
      sendTransaction: async (txArgs: unknown) => {
        sendTransactionCalls.push(txArgs);
        return tx(800 + sendTransactionCalls.length);
      },
      writeContract: async (writeArgs: unknown) => {
        writeCalls.push(writeArgs);
        return tx(900 + writeCalls.length);
      },
    };
    const publicClient = {
      readContract: async ({ functionName, args: readArgs }: { functionName: string; args?: readonly unknown[] }) => {
        readCalls.push({ functionName, args: readArgs });
        if (functionName === "rootAnchorUID") return rootUID;
        if (functionName === "resolvePath") {
          if (readArgs?.[0] === rootUID && readArgs?.[1] === "transports") return transportsUID;
          if (readArgs?.[0] === transportsUID && readArgs?.[1] === args.transportName) {
            return args.transportUID ?? zero;
          }
        }
        throw new Error(`unexpected readContract call: ${functionName}`);
      },
      waitForTransactionReceipt: async () => {
        throw new Error("no writes should be submitted");
      },
    };

    await assert.rejects(
      createExternalFileReference({
        name: "bad-link",
        mirrorUri: args.mirrorUri,
        transportName: args.transportName,
        contentType: "application/octet-stream",
        contentHash: zero,
        fileSize: 0n,
        parentAnchorUID,
        fileAnchorRefUID: zero,
        fileAnchorRecipient: account,
        knownFileAnchorUID: null,
        walletClient: walletClient as any,
        publicClient: publicClient as any,
        chainId: 31337,
        easAddress,
        indexerAddress,
        indexerAbi: [],
        anchorSchemaUID,
        dataSchemaUID,
        propertySchemaUID,
        pinSchemaUID,
        tagSchemaUID,
        mirrorSchemaUID,
        edgeResolverAddress,
        edgeResolverAbi: [],
      }),
      args.message,
    );

    assert.equal(sendTransactionCalls.length, 0, "invalid pasted links must not deploy storage");
    assert.equal(writeCalls.length, 0, "invalid pasted links must not submit attestations");
    return readCalls;
  };

  const dataReads = await runRejectedCase({
    mirrorUri: "data:text/plain;base64,aGVsbG8=",
    transportName: "ipfs",
    transportUID: ipfsTransportUID,
    message: /Inline data: URIs/,
  });
  assert.equal(dataReads.length, 0, "data: rejection should happen before any RPC read");

  const mismatchReads = await runRejectedCase({
    mirrorUri: "ipfs://bafybeigdyrzt/mismatch",
    transportName: "https",
    transportUID: uid(61),
    message: /does not match transport 'https'/,
  });
  assert.equal(mismatchReads.length, 0, "transport mismatch should happen before any RPC read");

  const missingReads = await runRejectedCase({
    mirrorUri: "ipfs://bafybeigdyrzt/missing",
    transportName: "ipfs",
    transportUID: null,
    message: /Transport anchor '\/transports\/ipfs' not found/,
  });
  assert.ok(
    missingReads.some(
      call => call.functionName === "resolvePath" && call.args?.[0] === transportsUID && call.args?.[1] === "ipfs",
    ),
    "missing transport should read /transports/ipfs before aborting",
  );
});

test("createExternalFileReference resolves supported external transports consistently", async () => {
  const cases: { transportName: string; mirrorUri: string; transportUID: `0x${string}` }[] = [
    { transportName: "ipfs", mirrorUri: "ipfs://bafybeigdyrzt/example", transportUID: uid(71) },
    { transportName: "arweave", mirrorUri: "ar://abc123", transportUID: uid(72) },
    { transportName: "https", mirrorUri: "https://example.com/file.txt", transportUID: uid(73) },
    { transportName: "magnet", mirrorUri: "magnet:?xt=urn:btih:0123456789abcdef", transportUID: uid(74) },
    { transportName: "onchain", mirrorUri: `web3://${address(75)}:31337`, transportUID: uid(75) },
  ];

  for (const item of cases) {
    const readCalls: { functionName: string; args?: readonly unknown[] }[] = [];
    const sendTransactionCalls: unknown[] = [];
    const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
    const receipts = new Map<`0x${string}`, unknown>();
    let nextUID = 1000;
    let nextTx = 1000;

    const walletClient = {
      account: { address: account },
      chain: { id: 31337 },
      sendTransaction: async (txArgs: unknown) => {
        sendTransactionCalls.push(txArgs);
        return tx(nextTx++);
      },
      writeContract: async ({ args }: { args: readonly unknown[] }) => {
        const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
        writeCalls.push(requests);
        const hash = tx(nextTx++);
        const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
        receipts.set(hash, { status: "success", logs });
        return hash;
      },
    };
    const publicClient = {
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
        readCalls.push({ functionName, args });
        if (functionName === "rootAnchorUID") return rootUID;
        if (functionName === "resolvePath") {
          if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
          if (args?.[0] === transportsUID && args?.[1] === item.transportName) return item.transportUID;
        }
        throw new Error(`unexpected readContract call: ${functionName}`);
      },
      waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
        const receipt = receipts.get(hash);
        if (!receipt) throw new Error(`missing receipt for ${hash}`);
        return receipt;
      },
    };

    await createExternalFileReference({
      name: `${item.transportName}.ref`,
      mirrorUri: item.mirrorUri,
      transportName: item.transportName,
      contentType: "application/octet-stream",
      contentHash: zero,
      fileSize: 0n,
      parentAnchorUID,
      fileAnchorRefUID: zero,
      fileAnchorRecipient: account,
      knownFileAnchorUID: null,
      walletClient: walletClient as any,
      publicClient: publicClient as any,
      chainId: 31337,
      easAddress,
      indexerAddress,
      indexerAbi: [],
      anchorSchemaUID,
      dataSchemaUID,
      propertySchemaUID,
      pinSchemaUID,
      tagSchemaUID,
      mirrorSchemaUID,
      edgeResolverAddress,
      edgeResolverAbi: [],
    });

    assert.equal(sendTransactionCalls.length, 0, `${item.transportName} should not deploy storage`);
    assert.ok(
      readCalls.some(
        call =>
          call.functionName === "resolvePath" &&
          call.args?.[0] === transportsUID &&
          call.args?.[1] === item.transportName,
      ),
      `should resolve /transports/${item.transportName}`,
    );
    const mirrorRequest = writeCalls.flat().find(request => request.schema === mirrorSchemaUID);
    assert.ok(mirrorRequest, `expected a MIRROR request for ${item.transportName}`);
    const [transportUID, uri] = decodeAbiParameters(
      [
        { name: "transport", type: "bytes32" },
        { name: "uri", type: "string" },
      ],
      mirrorRequest.data[0].data,
    );
    assert.equal(transportUID, item.transportUID);
    assert.equal(uri, item.mirrorUri);
  }
});

test("uploadOnchainFile falls back to SSTORE2/onchain mirror when /transports/data is absent", async () => {
  const readCalls: { functionName: string; args?: readonly unknown[] }[] = [];
  const sendTransactionCalls: unknown[] = [];
  const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 100;
  let nextTx = 1;
  let nextContract = 20;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    sendTransaction: async (args: unknown) => {
      sendTransactionCalls.push(args);
      const hash = tx(nextTx++);
      receipts.set(hash, { status: "success", contractAddress: address(nextContract++), logs: [] });
      return hash;
    },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      writeCalls.push(requests);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      readCalls.push({ functionName, args });
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return zero;
        if (args?.[0] === transportsUID && args?.[1] === "onchain") return onchainTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "dataByContentKey") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await uploadOnchainFile({
    name: "tiny.md",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/markdown",
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  });

  assert.equal(sendTransactionCalls.length, 2, "small-file fallback should deploy one chunk and one manager");
  assert.ok(
    readCalls.some(
      call => call.functionName === "resolvePath" && call.args?.[0] === transportsUID && call.args?.[1] === "data",
    ),
    "should probe /transports/data before falling back",
  );
  assert.ok(
    readCalls.some(
      call => call.functionName === "resolvePath" && call.args?.[0] === transportsUID && call.args?.[1] === "onchain",
    ),
    "should resolve /transports/onchain for the fallback mirror",
  );

  const mirrorRequest = writeCalls.flat().find(request => request.schema === mirrorSchemaUID);
  assert.ok(mirrorRequest, "expected a MIRROR multiAttest request");
  const [transportUID, uri] = decodeAbiParameters(
    [
      { name: "transport", type: "bytes32" },
      { name: "uri", type: "string" },
    ],
    mirrorRequest.data[0].data,
  );
  assert.equal(transportUID, onchainTransportUID);
  assert.match(uri, /^web3:\/\/0x[0-9a-f]{40}:31337$/);
  assert.ok(!uri.startsWith("data:"), "fallback mirror must not use data:");
});

test("uploadOnchainFile marks cancellation unavailable before the placement commit stage", async () => {
  const events: string[] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 200;
  let nextTx = 50;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      const schemaList = requests.map(request => `${request.schema}:${request.data.length}`).join(",");
      events.push(`write:${schemaList}`);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return uid(5);
      }
      if (functionName === "getAttestation") throw new Error("creator checks are not part of data: transport use");
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "dataByContentKey") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await uploadOnchainFile({
    name: "tiny.md",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/markdown",
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
    beforePlacement: async () => {
      events.push("beforePlacement");
    },
    onCanCancelChange: (canCancel: boolean) => {
      events.push(`canCancel:${canCancel}`);
    },
  } as any);

  const commitStart = events.findIndex(event => event === "canCancel:false");
  const firstCommitWrite = events.findIndex(
    event => event.startsWith(`write:${anchorSchemaUID}:1`) || event.startsWith(`write:${pinSchemaUID}:`),
  );

  assert.ok(events.includes("beforePlacement"), "pre-placement hook should run before the commit boundary");
  assert.ok(commitStart !== -1, "should notify the UI when app-level cancellation is no longer safe");
  assert.ok(firstCommitWrite !== -1, "expected placement commit writes");
  assert.ok(
    commitStart > events.indexOf("beforePlacement"),
    "commit-stage notification should follow pre-placement work",
  );
  assert.ok(commitStart < firstCommitWrite, "app-level cancellation must be disabled before commit writes are sent");
});

test("uploadOnchainFile uses a resolved /transports/data anchor regardless of creator", async () => {
  const dataTransportUID = uid(5);
  const sendTransactionCalls: unknown[] = [];
  const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 300;
  let nextTx = 80;
  let nextContract = 40;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    sendTransaction: async (args: unknown) => {
      sendTransactionCalls.push(args);
      const hash = tx(nextTx++);
      receipts.set(hash, { status: "success", contractAddress: address(nextContract++), logs: [] });
      return hash;
    },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      writeCalls.push(requests);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return dataTransportUID;
        if (args?.[0] === transportsUID && args?.[1] === "onchain") return onchainTransportUID;
      }
      if (functionName === "getAttestation") throw new Error("creator checks are not part of data: transport use");
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "dataByContentKey") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await uploadOnchainFile({
    name: "tiny.md",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/markdown",
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  });

  assert.equal(sendTransactionCalls.length, 0, "resolved data: transport should avoid chunk/manager deploys");
  const mirrorRequest = writeCalls.flat().find(request => request.schema === mirrorSchemaUID);
  assert.ok(mirrorRequest, "expected a MIRROR multiAttest request");
  const [transportUID, uri] = decodeAbiParameters(
    [
      { name: "transport", type: "bytes32" },
      { name: "uri", type: "string" },
    ],
    mirrorRequest.data[0].data,
  );
  assert.equal(transportUID, dataTransportUID);
  assert.match(uri, /^data:text\/markdown;base64,/, "should mint an inline data: mirror");
});

test("uploadOnchainFile falls back when the final data URI would exceed the mirror URI cap", async () => {
  const readCalls: { functionName: string; args?: readonly unknown[] }[] = [];
  const sendTransactionCalls: unknown[] = [];
  const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 400;
  let nextTx = 90;
  let nextContract = 60;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    sendTransaction: async (args: unknown) => {
      sendTransactionCalls.push(args);
      const hash = tx(nextTx++);
      receipts.set(hash, { status: "success", contractAddress: address(nextContract++), logs: [] });
      return hash;
    },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      writeCalls.push(requests);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      readCalls.push({ functionName, args });
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return uid(5);
        if (args?.[0] === transportsUID && args?.[1] === "onchain") return onchainTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "dataByContentKey") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await uploadOnchainFile({
    name: "tiny.md",
    bytes: new TextEncoder().encode("hello"),
    contentType: `text/plain;${"x".repeat(8_200)}`,
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  });

  assert.equal(sendTransactionCalls.length, 2, "oversized data URI should fall back to chunk + manager deploys");
  assert.ok(
    !readCalls.some(
      call => call.functionName === "resolvePath" && call.args?.[0] === transportsUID && call.args?.[1] === "data",
    ),
    "should skip /transports/data lookup when the final URI cannot pass MirrorResolver",
  );
  const mirrorRequest = writeCalls.flat().find(request => request.schema === mirrorSchemaUID);
  assert.ok(mirrorRequest, "expected a MIRROR multiAttest request");
  const [transportUID, uri] = decodeAbiParameters(
    [
      { name: "transport", type: "bytes32" },
      { name: "uri", type: "string" },
    ],
    mirrorRequest.data[0].data,
  );
  assert.equal(transportUID, onchainTransportUID);
  assert.match(uri, /^web3:\/\//, "should use an on-chain mirror when data: would exceed the cap");
});

test("uploadOnchainFile ancestor walk stops at a synthetic address-root parent", async () => {
  // Scenario: /0xaddr/folder/file.txt — folderUID is a real EAS attestation;
  // EFSIndexer returns bytes32(addr) as its parent (synthetic, not a real attestation).
  // Without the fix the walk queues a TAG for the synthetic UID → EAS NotFound revert
  // (or the mock throws and suppresses all TAGs). With the fix the walk breaks at the
  // synthetic parent and submits exactly one TAG (for the real folder).
  const folderUID = parentAnchorUID; // uid(4) — real EAS attestation
  // bytes32(uint160(account)): 24 zero hex chars followed by the 40-char address hex
  const syntheticAddressRoot = `0x${"0".repeat(24)}${account.slice(2)}` as `0x${string}`;

  const writeCalls: { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[][] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 500;
  let nextTx = 110;
  let nextContract = 80;

  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    sendTransaction: async () => {
      const hash = tx(nextTx++);
      receipts.set(hash, { status: "success", contractAddress: address(nextContract++), logs: [] });
      return hash;
    },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      writeCalls.push(requests);
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return zero;
        if (args?.[0] === transportsUID && args?.[1] === "onchain") return onchainTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "isActiveEdge") return false;
      if (functionName === "getParent" && args?.[0] === folderUID) return syntheticAddressRoot;
      throw new Error(`unexpected readContract call: ${functionName}(${JSON.stringify(args)})`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  await uploadOnchainFile({
    name: "file.txt",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/plain",
    parentAnchorUID: folderUID,
    fileAnchorRefUID: folderUID, // real folder UID → ancestor walk is NOT skipped
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  });

  const tagCount = writeCalls
    .flat()
    .filter(r => r.schema === tagSchemaUID)
    .reduce((n, r) => n + r.data.length, 0);
  assert.equal(
    tagCount,
    1,
    "ancestor walk must emit exactly one TAG (real folder) and stop before the synthetic address root",
  );
});

test("createExternalFileReference refuses a NON-canonical contentHash before writing anything", async () => {
  // PROPERTY values are non-revocable, so a bare `0x…` digest (the pre-specs/10 form,
  // which readers report as `malformed-claim`) would be a permanent broken claim.
  let wrote = false;
  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    writeContract: async () => {
      wrote = true;
      return tx(1);
    },
  };
  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "ipfs") return ipfsTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async () => ({ status: "success", logs: [] }),
  };
  for (const bad of [uid(99), "0x" + "7e".repeat(32), "F1220" + "AB".repeat(32), "f1220ab"]) {
    await assert.rejects(
      createExternalFileReference({
        name: "bad.md",
        mirrorUri: "ipfs://bafybeigdyrzt/example",
        transportName: "ipfs",
        contentType: "text/markdown",
        contentHash: bad,
        fileSize: 1n,
        parentAnchorUID,
        fileAnchorRefUID: zero,
        fileAnchorRecipient: account,
        walletClient: walletClient as any,
        publicClient: publicClient as any,
        chainId: 31337,
        easAddress,
        indexerAddress,
        indexerAbi: [],
        anchorSchemaUID,
        dataSchemaUID,
        propertySchemaUID,
        pinSchemaUID,
        tagSchemaUID,
        mirrorSchemaUID,
        edgeResolverAddress,
        edgeResolverAbi: [],
      }),
      /canonical multihash/,
    );
  }
  assert.equal(wrote, false, "nothing may be written for a malformed claim");
});

test("createExternalFileReference writes bzz:// only as a public root, and only where /transports/swarm exists", async () => {
  let wrote = false;
  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    writeContract: async () => {
      wrote = true;
      return tx(1);
    },
  };
  // A chain without a /transports/swarm anchor (live Sepolia today).
  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        return zero;
      }
      if (functionName === "resolveAnchor") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async () => ({ status: "success", logs: [] }),
  };
  const base = {
    name: "kite.txt",
    contentType: "text/plain",
    fileSize: 73n,
    parentAnchorUID,
    fileAnchorRefUID: zero,
    fileAnchorRecipient: account,
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 31337,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  };
  const root = `bzz://${"ab".repeat(32)}/`;
  await assert.rejects(
    createExternalFileReference({ ...base, mirrorUri: root, transportName: "swarm" }),
    /isn.t set up for Swarm/,
  );
  for (const bad of [`bzz://${"cd".repeat(64)}/`, `bzz://${"ab".repeat(32)}/page.html`, "bzz://example.eth/"])
    await assert.rejects(createExternalFileReference({ ...base, mirrorUri: bad, transportName: "swarm" }), /Swarm/);
  await assert.rejects(
    createExternalFileReference({
      ...base,
      mirrorUri: `https://gateway.example/bzz/${"cd".repeat(64)}/`,
      transportName: "https",
    }),
    /may be a private key/,
  );
  assert.equal(wrote, false, "nothing may be written");
});

// ── Sepolia: a chain with a gas policy ─────────────────────────────────────────

const { MAX_TX_GAS_LIMIT, policyGasLimit } = await import("../../lib/efs/gasPolicy.ts");
const { namedRevertReply, viemEstimateError } = await import("./viemErrorFixtures.ts");

type SepoliaRequest = { schema: `0x${string}`; data: readonly { refUID: `0x${string}`; data: `0x${string}` }[] };
type SepoliaSend = { data: `0x${string}`; gas?: bigint; account: unknown };
type SepoliaWrite = { requests: SepoliaRequest[]; gas?: bigint };

const dataTransportUID = uid(6);
const httpsTransportUID = uid(7);

// Roughly what each record costs on Sepolia since Glamsterdam (measured 2026-12-03).
const SEPOLIA_GAS_BY_SCHEMA: Record<string, bigint> = {
  [anchorSchemaUID]: 4_000_000n,
  [dataSchemaUID]: 1_100_000n,
  [mirrorSchemaUID]: 2_500_000n,
  [propertySchemaUID]: 800_000n,
  [pinSchemaUID]: 3_900_000n,
  [tagSchemaUID]: 3_500_000n,
};
const batchGas = (requests: readonly SepoliaRequest[]) =>
  requests.reduce((gas, r) => gas + SEPOLIA_GAS_BY_SCHEMA[r.schema] * BigInt(r.data.length), 0n);
// A deploy costs about 1,559 gas per byte of init code + 0.21M (measured, see gasPolicy.ts).
const deployGas = (data: `0x${string}`) => 210_000n + 1_559n * BigInt((data.length - 2) / 2);

/**
 * A Sepolia fake: estimates follow the measured costs, every send and write is
 * recorded with the gas limit it carried. `dataTransport` seeds /transports/data;
 * `tagParent` makes the parent an untagged folder under root, so the ancestor walk
 * sends one visibility TAG. `failEstimate` / `failDeployEstimate` fail chosen estimates.
 */
function makeSepoliaFake(
  opts: {
    dataTransport?: boolean;
    tagParent?: boolean;
    failEstimate?: (requests: readonly SepoliaRequest[]) => Error | undefined;
    failDeployEstimate?: (call: number) => Error | undefined;
  } = {},
) {
  const sends: SepoliaSend[] = [];
  const writes: SepoliaWrite[] = [];
  const deployEstimateAccounts: unknown[] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextUID = 100;
  let nextTx = 1;
  let nextContract = 20;
  let deployEstimates = 0;

  const walletClient = {
    account: { address: account },
    chain: { id: 11155111 },
    sendTransaction: async (args: SepoliaSend) => {
      sends.push(args);
      const hash = tx(nextTx++);
      receipts.set(hash, { status: "success", contractAddress: address(nextContract++), logs: [] });
      return hash;
    },
    writeContract: async ({ args, gas }: { args: readonly unknown[]; gas?: bigint }) => {
      const requests = args[0] as SepoliaRequest[];
      writes.push({ requests, gas });
      const hash = tx(nextTx++);
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };

  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return opts.dataTransport ? dataTransportUID : zero;
        if (args?.[0] === transportsUID && args?.[1] === "onchain") return onchainTransportUID;
        if (args?.[0] === transportsUID && args?.[1] === "https") return httpsTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "isActiveEdge") return false;
      if (functionName === "getParent") return rootUID;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    estimateContractGas: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as SepoliaRequest[];
      const failure = opts.failEstimate?.(requests);
      if (failure) throw failure;
      return batchGas(requests);
    },
    estimateGas: async ({ data, account: from }: { data: `0x${string}`; account: unknown }) => {
      deployEstimates += 1;
      deployEstimateAccounts.push(from);
      const failure = opts.failDeployEstimate?.(deployEstimates);
      if (failure) throw failure;
      return deployGas(data);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };

  const base = {
    contentType: "application/octet-stream",
    parentAnchorUID,
    ...(opts.tagParent ? {} : { fileAnchorRefUID: zero, fileAnchorRecipient: account }),
    walletClient: walletClient as any,
    publicClient: publicClient as any,
    chainId: 11155111,
    easAddress,
    indexerAddress,
    indexerAbi: [],
    anchorSchemaUID,
    dataSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    edgeResolverAddress,
    edgeResolverAbi: [],
  };
  const sizes = () => writes.map(w => w.requests.reduce((n, r) => n + r.data.length, 0));
  const mirrorUris = () =>
    writes
      .flatMap(w => w.requests)
      .filter(r => r.schema === mirrorSchemaUID)
      .map(r => decodeAbiParameters([{ type: "bytes32" }, { type: "string" }], r.data[0].data)[1]);
  return {
    sends,
    writes,
    base,
    sizes,
    mirrorUris,
    deployEstimateAccounts,
    deployEstimates: () => deployEstimates,
  };
}

// Real viem errors for a named revert, on each estimate path (see viemErrorFixtures.ts).
const unknownAnchor = namedRevertReply("EdgeResolver: unknown anchor");
const deployRevert = await viemEstimateError(unknownAnchor, "deploy");
const attestRevert = await viemEstimateError(unknownAnchor, "contract");

test("uploadOnchainFile on Sepolia uses the chain's chunk size, splits batches and sends every transaction with the policy gas", async () => {
  const fake = makeSepoliaFake({ tagParent: true });
  await uploadOnchainFile({ ...fake.base, name: "notes.bin", bytes: new Uint8Array(20_000).fill(7) });

  // 20,000 bytes at 9,400 per chunk = 3 chunk deploys, then the manager. A chunk's
  // deploy data is a 10-byte loader + a STOP byte + the bytes.
  const chunkByteLengths = fake.sends.slice(0, 3).map(call => (call.data.length - 2) / 2 - 11);
  assert.deepEqual(chunkByteLengths, [9_400, 9_400, 1_200]);
  assert.equal(fake.sends.length, 4, "three chunks and one manager");
  // Every deploy carries the estimate + 20%, held at 2^24; a full chunk is over 2^24 / 1.2.
  for (const send of fake.sends) {
    assert.equal(send.gas, policyGasLimit(deployGas(send.data)));
    assert.ok(send.gas! <= MAX_TX_GAS_LIMIT);
  }
  assert.equal(fake.sends[0].gas, MAX_TX_GAS_LIMIT);
  assert.ok(fake.deployEstimateAccounts.every(a => (a as { address: string }).address === account));

  // DATA; the 7-record content layer as 4 + 3; the file anchor; the 4 PINs as 2 + 2;
  // then the ancestor walk's one visibility TAG.
  assert.deepEqual(fake.sizes(), [1, 4, 3, 1, 2, 2, 1]);
  for (const write of fake.writes) {
    assert.equal(write.gas, policyGasLimit(batchGas(write.requests)));
    assert.ok(write.gas! <= MAX_TX_GAS_LIMIT);
  }
  assert.equal(fake.writes.at(-1)!.requests[0].schema, tagSchemaUID, "the TAG went out under the same policy");

  // The placement PIN (the one that points at the DATA) is the last record of the last
  // PIN transaction, so the file is not reachable before its properties are bound.
  const dataUID = uid(100);
  const pinWrites = fake.writes.filter(w => w.requests.every(r => r.schema === pinSchemaUID));
  assert.equal(pinWrites.length, 2);
  assert.ok(pinWrites[0].requests[0].data.every(d => d.refUID !== dataUID));
  assert.equal(pinWrites[1].requests[0].data.at(-1)?.refUID, dataUID);
});

test("uploadOnchainFile on Sepolia estimates every chunk first, so a failed estimate deploys nothing", async () => {
  const fake = makeSepoliaFake({ failDeployEstimate: call => (call === 2 ? deployRevert : undefined) });
  await assert.rejects(
    uploadOnchainFile({ ...fake.base, name: "notes.bin", bytes: new Uint8Array(20_000).fill(7) }),
    /^GasRefusal: Chunk 2 of 3 was not sent \(the node says it would revert: /,
  );
  assert.equal(fake.sends.length, 0);
  assert.equal(fake.writes.length, 0);
});

test("uploadOnchainFile on Sepolia stops before the manager deploy when its estimate fails", async () => {
  // Calls 1–3 are the chunks; 4 is the manager. (A node that is unavailable is asked
  // again after 1 s and 2 s, which gasPolicy.test.ts covers; a revert is not.)
  const fake = makeSepoliaFake({ failDeployEstimate: call => (call >= 4 ? deployRevert : undefined) });
  await assert.rejects(
    uploadOnchainFile({ ...fake.base, name: "notes.bin", bytes: new Uint8Array(20_000).fill(7) }),
    /^GasRefusal: The chunk manager was not sent \(the node says it would revert: EdgeResolver: unknown anchor\)\.$/,
  );
  assert.equal(fake.deployEstimates(), 4, "not asked again");
  assert.equal(fake.sends.length, 3, "only the chunks");
  assert.equal(fake.writes.length, 0);
});

test("uploadOnchainFile on Sepolia inlines only up to 1,024 bytes, and only as a URI under 3,000 bytes", async () => {
  const inline = makeSepoliaFake({ dataTransport: true });
  await uploadOnchainFile({ ...inline.base, name: "a.bin", bytes: new Uint8Array(1_024).fill(1) });
  assert.equal(inline.sends.length, 0, "no deploys");
  assert.match(inline.mirrorUris()[0], /^data:application\/octet-stream;base64,/);

  const over = makeSepoliaFake({ dataTransport: true });
  await uploadOnchainFile({ ...over.base, name: "b.bin", bytes: new Uint8Array(1_025).fill(1) });
  assert.equal(over.sends.length, 2, "one chunk and the manager");
  assert.match(over.mirrorUris()[0], /^web3:\/\//);

  // A long content type can push a small file's data: URI past 3,000 bytes.
  const longType = makeSepoliaFake({ dataTransport: true });
  await uploadOnchainFile({
    ...longType.base,
    name: "c.bin",
    contentType: `application/x-${"z".repeat(1_700)}`,
    bytes: new Uint8Array(1_000).fill(1),
  });
  assert.equal(longType.sends.length, 2);
  assert.match(longType.mirrorUris()[0], /^web3:\/\//);
});

test("uploadOnchainFile on Sepolia stops, with the file not yet reachable, when a PIN estimate fails after the anchor landed", async () => {
  const fake = makeSepoliaFake({
    failEstimate: requests => (requests.every(r => r.schema === pinSchemaUID) ? attestRevert : undefined),
  });
  await assert.rejects(
    uploadOnchainFile({ ...fake.base, name: "notes.bin", bytes: new Uint8Array(100).fill(7) }),
    /layer 2 was not sent \(the node says it would revert: EdgeResolver: unknown anchor\)\./,
  );
  assert.ok(fake.writes.some(w => w.requests.some(r => r.schema === anchorSchemaUID && r.data.length === 1)));
  assert.ok(!fake.writes.some(w => w.requests.some(r => r.schema === pinSchemaUID)), "no PIN was sent");
});

test("createExternalFileReference on Sepolia refuses a link over 3,000 bytes before sending anything", async () => {
  const fake = makeSepoliaFake();
  const ok = `https://example.com/${"x".repeat(2_980)}`; // 3,000 bytes
  const tooLong = `${ok}x`;
  await assert.rejects(
    createExternalFileReference({ ...fake.base, name: "page.html", mirrorUri: tooLong, transportName: "https" }),
    /^Error: This link is 3,001 bytes; on this network a mirror link can be at most 3,000 bytes/,
  );
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.sends.length, 0);

  await createExternalFileReference({ ...fake.base, name: "page.html", mirrorUri: ok, transportName: "https" });
  assert.deepEqual(fake.mirrorUris(), [ok]);
});

test("uploadOnchainFile refuses a file above the chain's on-chain size limit before sending anything", async () => {
  const fake = makeSepoliaFake();
  await assert.rejects(
    uploadOnchainFile({ ...fake.base, name: "big.bin", bytes: new Uint8Array(9_400 * 125 + 1) }),
    /^Error: File too large for on-chain upload: it is 1,175,001 bytes, and this network takes at most 1,175,000 bytes \(125 chunks of 9,400 bytes\)\./,
  );
  assert.equal(fake.sends.length, 0);
  assert.equal(fake.deployEstimates(), 0);
});

// ── Storage deploys that fail must stop the upload before any record is written ──

/**
 * A one-chunk SSTORE2 upload (no /transports/data, so "hello" goes on chain) whose
 * storage receipts and `/transports/onchain` lookup the caller controls.
 */
function storageDeployHarness(opts: {
  /** Receipt status per storage deploy, in send order (chunk first, then manager). */
  deployStatus?: ("success" | "reverted")[];
  onchainTransport?: `0x${string}`;
}) {
  const sent: unknown[] = [];
  const written: unknown[] = [];
  const receipts = new Map<`0x${string}`, unknown>();
  let nextTx = 1;
  const walletClient = {
    account: { address: account },
    chain: { id: 31337 },
    sendTransaction: async (args: unknown) => {
      const status = opts.deployStatus?.[sent.length] ?? "success";
      sent.push(args);
      const hash = tx(nextTx++);
      // A reverted creation still names the address it WOULD have used.
      receipts.set(hash, { status, contractAddress: address(20 + sent.length), transactionHash: hash, logs: [] });
      return hash;
    },
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      written.push(args[0]);
      const requests = args[0] as { schema: `0x${string}`; data: readonly { data: `0x${string}` }[] }[];
      const hash = tx(nextTx++);
      let nextUID = 900 + written.length * 20;
      const logs = requests.flatMap(request => request.data.map(() => attestedLog(request.schema, uid(nextUID++))));
      receipts.set(hash, { status: "success", logs });
      return hash;
    },
  };
  const publicClient = {
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === "rootAnchorUID") return rootUID;
      if (functionName === "resolvePath") {
        if (args?.[0] === rootUID && args?.[1] === "transports") return transportsUID;
        if (args?.[0] === transportsUID && args?.[1] === "data") return zero;
        if (args?.[0] === transportsUID && args?.[1] === "onchain") return opts.onchainTransport ?? onchainTransportUID;
      }
      if (functionName === "resolveAnchor") return zero;
      if (functionName === "dataByContentKey") return zero;
      throw new Error(`unexpected readContract call: ${functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      const receipt = receipts.get(hash);
      if (!receipt) throw new Error(`missing receipt for ${hash}`);
      return receipt;
    },
  };
  const upload = () =>
    uploadOnchainFile({
      name: "tiny.md",
      bytes: new TextEncoder().encode("hello"),
      contentType: "text/markdown",
      parentAnchorUID,
      fileAnchorRefUID: zero,
      fileAnchorRecipient: account,
      walletClient: walletClient as any,
      publicClient: publicClient as any,
      chainId: 31337,
      easAddress,
      indexerAddress,
      indexerAbi: [],
      anchorSchemaUID,
      dataSchemaUID,
      propertySchemaUID,
      pinSchemaUID,
      tagSchemaUID,
      mirrorSchemaUID,
      edgeResolverAddress,
      edgeResolverAbi: [],
    });
  return { upload, sent, written };
}

test("uploadOnchainFile stops at a reverted chunk deploy: no manager, no file record", async () => {
  const h = storageDeployHarness({ deployStatus: ["reverted"] });
  await assert.rejects(h.upload(), /Chunk 1 of 1 was not deployed: its transaction reverted/);
  assert.equal(h.sent.length, 1, "the manager must not be deployed over a chunk with no code");
  assert.equal(h.written.length, 0, "no attestation may point at storage that is not there");
});

test("uploadOnchainFile stops at a reverted manager deploy: no file record", async () => {
  const h = storageDeployHarness({ deployStatus: ["success", "reverted"] });
  await assert.rejects(h.upload(), /Chunk manager was not deployed: its transaction reverted/);
  assert.equal(h.sent.length, 2);
  assert.equal(h.written.length, 0, "no MIRROR may name a manager address with no code");
});

test("uploadOnchainFile finds /transports/onchain before it deploys anything", async () => {
  const h = storageDeployHarness({ onchainTransport: zero });
  await assert.rejects(h.upload(), /Transport anchor '\/transports\/onchain' not found/);
  assert.equal(h.sent.length, 0, "no chunk may be paid for when the MIRROR could never be attested");
  assert.equal(h.written.length, 0);
});
