import {
  LayeredWriteError,
  type PlannedAttestation,
  type RefOrUID,
  SUBMIT_CANCELLED,
  isSymbolicRef,
  submitLayered,
} from "../../lib/efs/submitLayered.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";

const ZERO_UID = `0x${"0".repeat(64)}` as const;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
const EAS_ADDRESS = "0x000000000000000000000000000000000000eaa5" as const;
const ATTESTER = "0x000000000000000000000000000000000000a11c" as const;
const ACCOUNT = { address: ATTESTER } as const;
const SCHEMA_A = `0x${"a".repeat(64)}` as const;
const SCHEMA_B = `0x${"b".repeat(64)}` as const;
const SCHEMA_C = `0x${"c".repeat(64)}` as const;

const attestedEvent = parseAbiItem(
  "event Attested(address indexed recipient, address indexed attester, bytes32 uid, bytes32 indexed schemaUID)",
);

function uid(n: number): `0x${string}` {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function attestedLog(schemaUID: `0x${string}`, mintedUID: `0x${string}`) {
  return {
    address: EAS_ADDRESS,
    data: encodeAbiParameters([{ type: "bytes32", name: "uid" }], [mintedUID]),
    topics: encodeEventTopics({
      abi: [attestedEvent],
      eventName: "Attested",
      args: {
        recipient: ZERO_ADDRESS,
        attester: ATTESTER,
        schemaUID,
      },
    }) as [`0x${string}`, ...`0x${string}`[]],
  };
}

function makeCtx(receiptUidsByTx: readonly (readonly [`0x${string}`, `0x${string}`][])[]) {
  const receipts = [...receiptUidsByTx];
  const writes: unknown[] = [];
  let writeIndex = 0;
  const walletClient = {
    writeContract: async (args: unknown) => {
      writes.push(args);
      writeIndex += 1;
      return uid(10_000 + writeIndex);
    },
  };
  const publicClient = {
    waitForTransactionReceipt: async () => {
      const layer = receipts.shift();
      if (!layer) throw new Error("unexpected receipt wait");
      return {
        status: "success" as const,
        logs: layer.map(([schema, minted]) => attestedLog(schema, minted)),
      };
    },
  };
  return { walletClient, publicClient, writes };
}

function plan(overrides: Partial<PlannedAttestation> & Pick<PlannedAttestation, "ref" | "layer" | "schema">) {
  return {
    data: "0x" as const,
    revocable: false,
    refUID: ZERO_UID as RefOrUID,
    ...overrides,
  } satisfies PlannedAttestation;
}

test("isSymbolicRef only accepts symbolic ref objects", () => {
  assert.equal(isSymbolicRef({ ref: "DATA" }), true);
  assert.equal(isSymbolicRef(ZERO_UID), false);
});

test("submitLayered submits one multiAttest per layer and threads mined UIDs into later layers", async () => {
  const dataUID = uid(1);
  const mirrorUID = uid(2);
  const pinUID = uid(3);
  const { walletClient, publicClient, writes } = makeCtx([
    [[SCHEMA_A, dataUID]],
    [
      [SCHEMA_B, mirrorUID],
      [SCHEMA_C, pinUID],
    ],
  ]);

  const result = await submitLayered(
    [
      plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
      plan({
        ref: "MIRROR",
        layer: 2,
        schema: SCHEMA_B,
        revocable: true,
        refUID: { ref: "DATA" },
        data: "0x1234",
      }),
      plan({
        ref: "PIN",
        layer: 2,
        schema: SCHEMA_C,
        revocable: true,
        refUID: { ref: "DATA" },
        definitionRef: { ref: "DATA" },
      }),
    ],
    {
      walletClient: walletClient as any,
      publicClient: publicClient as any,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as any,
    },
  );

  assert.equal(writes.length, 2);
  assert.equal(result.get("DATA"), dataUID);
  assert.equal(result.get("MIRROR"), mirrorUID);
  assert.equal(result.get("PIN"), pinUID);

  const secondWrite = writes[1] as {
    args: readonly [
      readonly {
        schema: `0x${string}`;
        data: readonly { refUID: `0x${string}`; data: `0x${string}` }[];
      }[],
    ];
  };
  const [, pinRequest] = secondWrite.args[0];
  assert.equal(pinRequest.schema, SCHEMA_C);
  assert.equal(pinRequest.data[0].refUID, dataUID);
  assert.equal(pinRequest.data[0].data, encodeAbiParameters([{ name: "definition", type: "bytes32" }], [dataUID]));
});

test("submitLayered maps Attested events using grouped-by-schema request order", async () => {
  const alphaUID = uid(11);
  const gammaUID = uid(33);
  const betaUID = uid(22);
  const { walletClient, publicClient, writes } = makeCtx([
    [
      [SCHEMA_A, alphaUID],
      [SCHEMA_A, gammaUID],
      [SCHEMA_B, betaUID],
    ],
  ]);

  const result = await submitLayered(
    [
      plan({ ref: "alpha", layer: 1, schema: SCHEMA_A }),
      plan({ ref: "beta", layer: 1, schema: SCHEMA_B }),
      plan({ ref: "gamma", layer: 1, schema: SCHEMA_A }),
    ],
    {
      walletClient: walletClient as any,
      publicClient: publicClient as any,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as any,
    },
  );

  assert.equal(result.get("alpha"), alphaUID);
  assert.equal(result.get("gamma"), gammaUID);
  assert.equal(result.get("beta"), betaUID);

  const write = writes[0] as {
    args: readonly [
      readonly {
        schema: `0x${string}`;
        data: readonly unknown[];
      }[],
    ];
  };
  assert.deepEqual(
    write.args[0].map(request => [request.schema, request.data.length]),
    [
      [SCHEMA_A, 2],
      [SCHEMA_B, 1],
    ],
  );
});

test("submitLayered rejects a forward symbolic ref before sending the layer", async () => {
  const { walletClient, publicClient, writes } = makeCtx([]);

  await assert.rejects(
    () =>
      submitLayered([plan({ ref: "bad", layer: 1, schema: SCHEMA_A, refUID: { ref: "future" } })], {
        walletClient: walletClient as any,
        publicClient: publicClient as any,
        easAddress: EAS_ADDRESS,
        account: ACCOUNT as any,
      }),
    /unresolved symbolic ref 'future'/,
  );
  assert.equal(writes.length, 0);
});

test("submitLayered cancels at a layer boundary before opening the next wallet prompt", async () => {
  const { walletClient, publicClient, writes } = makeCtx([[[SCHEMA_A, uid(1)]]]);
  let cancelled = false;

  await assert.rejects(
    async () => {
      await submitLayered(
        [
          plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
          plan({ ref: "MIRROR", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
        ],
        {
          walletClient: walletClient as any,
          publicClient: publicClient as any,
          easAddress: EAS_ADDRESS,
          account: ACCOUNT as any,
          isCancelled: () => cancelled,
          onLayer: () => {
            cancelled = true;
          },
        },
      );
    },
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, SUBMIT_CANCELLED);
      return true;
    },
  );
  assert.equal(writes.length, 1);
});

test("submitLayered preserves landed UIDs when a later wallet prompt is rejected", async () => {
  const dataUID = uid(101);
  const mirrorUID = uid(102);
  const writes: unknown[] = [];
  const walletClient = {
    writeContract: async (args: unknown) => {
      writes.push(args);
      if (writes.length === 3) throw new Error("User rejected the request");
      return uid(20_000 + writes.length);
    },
  };
  const receipts = [[[SCHEMA_A, dataUID]], [[SCHEMA_B, mirrorUID]]];
  const publicClient = {
    waitForTransactionReceipt: async () => {
      const layer = receipts.shift();
      if (!layer) throw new Error("unexpected receipt wait");
      return {
        status: "success" as const,
        logs: layer.map(([schema, minted]) => attestedLog(schema as `0x${string}`, minted as `0x${string}`)),
      };
    },
  };

  await assert.rejects(
    () =>
      submitLayered(
        [
          plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
          plan({ ref: "MIRROR", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
          plan({ ref: "PIN", layer: 3, schema: SCHEMA_C, refUID: { ref: "DATA" } }),
        ],
        {
          walletClient: walletClient as any,
          publicClient: publicClient as any,
          easAddress: EAS_ADDRESS,
          account: ACCOUNT as any,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof LayeredWriteError);
      assert.equal(error.layer, 3);
      assert.equal(error.txHash, undefined);
      assert.equal(error.landed.get("DATA"), dataUID);
      assert.equal(error.landed.get("MIRROR"), mirrorUID);
      assert.match(error.message, /User rejected the request/);
      return true;
    },
  );
  assert.equal(writes.length, 3);
});

test("submitLayered preserves tx hash and landed UIDs when receipt waiting fails", async () => {
  const dataUID = uid(301);
  const writes: unknown[] = [];
  const txHashes = [uid(30_001), uid(30_002)];
  const walletClient = {
    writeContract: async (args: unknown) => {
      writes.push(args);
      return txHashes[writes.length - 1]!;
    },
  };
  const publicClient = {
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      if (hash === txHashes[1]) throw new Error("receipt timeout");
      return {
        status: "success" as const,
        logs: [attestedLog(SCHEMA_A, dataUID)],
      };
    },
  };

  await assert.rejects(
    () =>
      submitLayered(
        [
          plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
          plan({ ref: "MIRROR", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
        ],
        {
          walletClient: walletClient as any,
          publicClient: publicClient as any,
          easAddress: EAS_ADDRESS,
          account: ACCOUNT as any,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof LayeredWriteError);
      assert.equal(error.layer, 2);
      assert.equal(error.txHash, txHashes[1]);
      assert.equal(error.landed.get("DATA"), dataUID);
      assert.match(error.message, /receipt timeout/);
      return true;
    },
  );
  assert.equal(writes.length, 2);
});

test("submitLayered preserves tx hash and landed UIDs when a layer reverts", async () => {
  const dataUID = uid(351);
  const writes: unknown[] = [];
  const txHashes = [uid(35_001), uid(35_002)];
  const walletClient = {
    writeContract: async (args: unknown) => {
      writes.push(args);
      return txHashes[writes.length - 1]!;
    },
  };
  const publicClient = {
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => ({
      status: hash === txHashes[1] ? ("reverted" as const) : ("success" as const),
      logs: hash === txHashes[0] ? [attestedLog(SCHEMA_A, dataUID)] : [],
    }),
  };

  await assert.rejects(
    () =>
      submitLayered(
        [
          plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
          plan({ ref: "MIRROR", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
        ],
        {
          walletClient: walletClient as any,
          publicClient: publicClient as any,
          easAddress: EAS_ADDRESS,
          account: ACCOUNT as any,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof LayeredWriteError);
      assert.equal(error.layer, 2);
      assert.equal(error.txHash, txHashes[1]);
      assert.equal(error.landed.get("DATA"), dataUID);
      assert.match(error.message, /reverted/);
      return true;
    },
  );
  assert.equal(writes.length, 2);
});

test("submitLayered preserves tx hash and landed UIDs when Attested logs are missing", async () => {
  const dataUID = uid(401);
  const writes: unknown[] = [];
  const txHashes = [uid(40_001), uid(40_002)];
  const walletClient = {
    writeContract: async (args: unknown) => {
      writes.push(args);
      return txHashes[writes.length - 1]!;
    },
  };
  const publicClient = {
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => ({
      status: "success" as const,
      logs: hash === txHashes[0] ? [attestedLog(SCHEMA_A, dataUID)] : [],
    }),
  };

  await assert.rejects(
    () =>
      submitLayered(
        [
          plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
          plan({ ref: "MIRROR", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
        ],
        {
          walletClient: walletClient as any,
          publicClient: publicClient as any,
          easAddress: EAS_ADDRESS,
          account: ACCOUNT as any,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof LayeredWriteError);
      assert.equal(error.layer, 2);
      assert.equal(error.txHash, txHashes[1]);
      assert.equal(error.landed.get("DATA"), dataUID);
      assert.match(error.message, /Attested event/);
      return true;
    },
  );
  assert.equal(writes.length, 2);
});

test("submitLayered passes the selected account and chain to every layer write", async () => {
  const chain = {
    id: 11155111,
    name: "Sepolia",
    nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  } as const;
  const { walletClient, publicClient, writes } = makeCtx([[[SCHEMA_A, uid(201)]], [[SCHEMA_B, uid(202)]]]);

  await submitLayered(
    [
      plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
      plan({ ref: "MIRROR", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
    ],
    {
      walletClient: walletClient as any,
      publicClient: publicClient as any,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as any,
      chain: chain as any,
    },
  );

  assert.equal(writes.length, 2);
  for (const write of writes as { account: typeof ACCOUNT; chain: typeof chain }[]) {
    assert.equal(write.account, ACCOUNT);
    assert.equal(write.chain, chain);
  }
});

// ── maxTxGas: a layer above the chain's gas ceiling goes out in parts ──────────────

type FakeRequests = readonly { schema: `0x${string}`; data: readonly unknown[] }[];

/**
 * A chain where every attestation costs `perAttestation` gas. `writeContract` mints
 * UIDs in the order EAS would emit them (the grouped request order), so a test can
 * check both what was sent and what was threaded forward.
 */
function makeGasCtx(perAttestation: bigint, opts: { failWriteAt?: number; failEstimate?: boolean } = {}) {
  const writes: FakeRequests[] = [];
  const estimates: FakeRequests[] = [];
  const receipts = new Map<`0x${string}`, { status: "success"; logs: ReturnType<typeof attestedLog>[] }>();
  let nextUid = 500;
  const sizeOf = (requests: FakeRequests) => requests.reduce((n, r) => n + r.data.length, 0);
  const walletClient = {
    writeContract: async ({ args }: { args: readonly unknown[] }) => {
      const requests = args[0] as FakeRequests;
      if (opts.failWriteAt === writes.length + 1) throw new Error("user rejected");
      writes.push(requests);
      const hash = uid(20_000 + writes.length);
      receipts.set(hash, {
        status: "success",
        logs: requests.flatMap(r => r.data.map(() => attestedLog(r.schema, uid(nextUid++)))),
      });
      return hash;
    },
  };
  const publicClient = {
    estimateContractGas: async ({ args }: { args: readonly unknown[] }) => {
      if (opts.failEstimate) throw new Error("execution reverted: BadThing()");
      const requests = args[0] as FakeRequests;
      estimates.push(requests);
      return perAttestation * BigInt(sizeOf(requests));
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => receipts.get(hash)!,
  };
  return { walletClient, publicClient, writes, estimates, sizeOf };
}

const sevenInOneLayer = () => [
  plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
  ...["m", "k1", "p1", "k2", "p2", "k3", "p3"].map(ref =>
    plan({ ref, layer: 2, schema: ref.startsWith("p") ? SCHEMA_C : SCHEMA_B, refUID: { ref: "DATA" } }),
  ),
];

test("submitLayered makes no estimate call when no gas ceiling is set", async () => {
  const { walletClient, publicClient, writes, estimates } = makeGasCtx(9_000_000n);
  await submitLayered(sevenInOneLayer(), {
    walletClient: walletClient as never,
    publicClient: publicClient as never,
    easAddress: EAS_ADDRESS,
    account: ACCOUNT as never,
  });
  assert.equal(estimates.length, 0);
  assert.equal(writes.length, 2, "one transaction per layer");
});

test("submitLayered keeps a layer whole when its estimate is at or under the ceiling", async () => {
  const { walletClient, publicClient, writes, sizeOf } = makeGasCtx(2_000_000n);
  await submitLayered(sevenInOneLayer(), {
    walletClient: walletClient as never,
    publicClient: publicClient as never,
    easAddress: EAS_ADDRESS,
    account: ACCOUNT as never,
    maxTxGas: 14_000_000n, // exactly the 7-record layer's estimate
  });
  assert.deepEqual(writes.map(sizeOf), [1, 7]);
});

test("submitLayered halves a layer above the ceiling and threads every part's UIDs", async () => {
  const { walletClient, publicClient, writes, sizeOf } = makeGasCtx(2_400_000n);
  const onLayer: { layer: number; refs: string[] }[] = [];
  const progress: string[] = [];
  const resolved = await submitLayered(
    [...sevenInOneLayer(), plan({ ref: "pin", layer: 3, schema: SCHEMA_A, refUID: { ref: "p3" } })],
    {
      walletClient: walletClient as never,
      publicClient: publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 15_000_000n, // 7 × 2.4M = 16.8M is over; 4 × 2.4M = 9.6M is under
      onLayer: e => onLayer.push({ layer: e.layer, refs: e.minted.map(m => m.ref) }),
      onProgress: m => progress.push(m),
    },
  );

  assert.deepEqual(writes.map(sizeOf), [1, 4, 3, 1], "DATA, then the layer as 4 + 3, then the next layer");
  // Parts follow plan order; inside a part the refs follow the grouped (by schema) order.
  assert.deepEqual(onLayer, [
    { layer: 1, refs: ["DATA"] },
    { layer: 2, refs: ["m", "k1", "k2", "p1"] },
    { layer: 2, refs: ["p2", "p3", "k3"] },
    { layer: 3, refs: ["pin"] },
  ]);
  assert.equal(new Set(resolved.values()).size, 9, "every ref has its own UID");
  // The next layer's refUID is the UID minted for p3 in the SECOND part.
  const lastRequest = writes[3][0].data[0] as { refUID: `0x${string}` };
  assert.equal(lastRequest.refUID, resolved.get("p3"));
  assert.ok(progress.includes("Submitting layer 2 (part 1): 4 of 7 attestations…"));
  assert.ok(progress.includes("Submitting layer 2 (part 2): 3 of 7 attestations…"));
});

test("submitLayered keeps halving until every part fits", async () => {
  const { walletClient, publicClient, writes, sizeOf } = makeGasCtx(6_000_000n);
  await submitLayered(
    ["a", "b", "c", "d"].map(ref => plan({ ref, layer: 1, schema: SCHEMA_A })),
    {
      walletClient: walletClient as never,
      publicClient: publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 15_000_000n, // two fit (12M), three do not
    },
  );
  assert.deepEqual(writes.map(sizeOf), [2, 2]);

  const tight = makeGasCtx(6_000_000n);
  await submitLayered(
    ["a", "b", "c"].map(ref => plan({ ref, layer: 1, schema: SCHEMA_A })),
    {
      walletClient: tight.walletClient as never,
      publicClient: tight.publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 7_000_000n, // one at a time
    },
  );
  assert.deepEqual(tight.writes.map(tight.sizeOf), [1, 1, 1]);
});

test("submitLayered refuses a single attestation above the ceiling without sending it", async () => {
  const { walletClient, publicClient, writes } = makeGasCtx(20_000_000n);
  await assert.rejects(
    submitLayered([plan({ ref: "huge", layer: 1, schema: SCHEMA_A })], {
      walletClient: walletClient as never,
      publicClient: publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 15_000_000n,
    }),
    (e: unknown) =>
      e instanceof LayeredWriteError &&
      e.txHash === undefined &&
      /one attestation needs about 20000000 gas, above this chain's limit of 15000000/.test(e.message),
  );
  assert.equal(writes.length, 0);
});

test("submitLayered stops, without sending, when the gas estimate fails", async () => {
  const { walletClient, publicClient, writes } = makeGasCtx(1n, { failEstimate: true });
  await assert.rejects(
    submitLayered(sevenInOneLayer(), {
      walletClient: walletClient as never,
      publicClient: publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 15_000_000n,
    }),
    (e: unknown) =>
      e instanceof LayeredWriteError &&
      e.layer === 1 &&
      e.landed.size === 0 &&
      /layer 1 was not sent \(gas estimate failed: execution reverted: BadThing\(\)\)/.test(e.message),
  );
  assert.equal(writes.length, 0);
});

test("submitLayered reports the parts that landed when a later part of the layer fails", async () => {
  // Writes: DATA (1), layer 2 part 1 (2), layer 2 part 2 (3) ← rejected in the wallet.
  const { walletClient, publicClient, writes, sizeOf } = makeGasCtx(2_400_000n, { failWriteAt: 3 });
  await assert.rejects(
    submitLayered(sevenInOneLayer(), {
      walletClient: walletClient as never,
      publicClient: publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 15_000_000n,
    }),
    (e: unknown) =>
      e instanceof LayeredWriteError &&
      e.layer === 2 &&
      /layer 2 \(part 2\) was not sent \(user rejected\)/.test(e.message) &&
      ["DATA", "m", "k1", "p1", "k2"].every(ref => e.landed.has(ref)) &&
      !e.landed.has("p2"),
  );
  assert.deepEqual(writes.map(sizeOf), [1, 4]);
});

test("submitLayered checks for cancellation before each part of a split layer", async () => {
  const { walletClient, publicClient, writes, sizeOf } = makeGasCtx(2_400_000n);
  await assert.rejects(
    submitLayered(sevenInOneLayer(), {
      walletClient: walletClient as never,
      publicClient: publicClient as never,
      easAddress: EAS_ADDRESS,
      account: ACCOUNT as never,
      maxTxGas: 15_000_000n,
      isCancelled: () => writes.length === 2, // after DATA and the first part
    }),
    (e: unknown) => e instanceof Error && e.message === SUBMIT_CANCELLED,
  );
  assert.deepEqual(writes.map(sizeOf), [1, 4]);
});
