import type { PlannedAttestation, RefOrUID } from "../../lib/efs/submitLayered.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from "viem";

// submitLayered.ts imports its siblings without a file extension (as the app does), which
// node's own resolver does not accept; resolve those the way uploadOnchainFile.test.ts does.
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

const { LayeredWriteError, SUBMIT_CANCELLED, isSymbolicRef, submitLayered } = await import(
  "../../lib/efs/submitLayered.ts"
);
const { MAX_TX_GAS_LIMIT, policyGasLimit } = await import("../../lib/efs/gasPolicy.ts");
const { allViemEstimateErrors } = await import("./viemErrorFixtures.ts");
// Real viem errors, built by viem's http transport from raw JSON-RPC replies.
const viemErrors = await allViemEstimateErrors();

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
type FakeWrite = { requests: FakeRequests; gas: bigint | undefined; hasGasKey: boolean };

/** What a node's estimate failure looks like by the time viem's estimateContractGas throws it. */
const namedRevert = () => viemErrors["namedRevert/contract"];
const bareRevert = () => viemErrors["bareRevert/contract"];
const unavailable = () => viemErrors["rateLimited/contract"];
const unfunded = () => viemErrors["unfunded/contract"];
/** A record whose data marks it, so a fake node can fail any batch that holds it. */
const BAD = "0xbad0" as const;
const holdsBad = (requests: FakeRequests) =>
  requests.some(r => r.data.some(d => (d as { data?: string }).data === BAD));

/**
 * A chain where every attestation costs `perAttestation` gas. `writeContract` mints
 * UIDs in the order EAS would emit them (the grouped request order), so a test can
 * check both what was sent and what was threaded forward. `estimateError` decides,
 * per estimate call, whether the node fails it instead of answering.
 */
function makeGasCtx(
  perAttestation: bigint,
  opts: {
    failWriteAt?: number;
    estimateError?: (size: number, call: number, requests: FakeRequests) => Error | undefined;
    onEstimate?: () => void;
  } = {},
) {
  const writes: FakeWrite[] = [];
  const estimates: FakeRequests[] = [];
  const estimateAccounts: unknown[] = [];
  let estimateCalls = 0;
  const receipts = new Map<`0x${string}`, { status: "success"; logs: ReturnType<typeof attestedLog>[] }>();
  let nextUid = 500;
  const sizeOf = (requests: FakeRequests) => requests.reduce((n, r) => n + r.data.length, 0);
  const walletClient = {
    writeContract: async (args: { args: readonly unknown[]; gas?: bigint }) => {
      const requests = args.args[0] as FakeRequests;
      if (opts.failWriteAt === writes.length + 1) throw new Error("user rejected");
      writes.push({ requests, gas: args.gas, hasGasKey: "gas" in args });
      const hash = uid(20_000 + writes.length);
      receipts.set(hash, {
        status: "success",
        logs: requests.flatMap(r => r.data.map(() => attestedLog(r.schema, uid(nextUid++)))),
      });
      return hash;
    },
  };
  const publicClient = {
    estimateContractGas: async ({ args, account }: { args: readonly unknown[]; account: unknown }) => {
      estimateCalls += 1;
      opts.onEstimate?.();
      const requests = args[0] as FakeRequests;
      estimateAccounts.push(account);
      const failure = opts.estimateError?.(sizeOf(requests), estimateCalls, requests);
      if (failure) throw failure;
      estimates.push(requests);
      return perAttestation * BigInt(sizeOf(requests));
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => receipts.get(hash)!,
  };
  const sizes = () => writes.map(w => sizeOf(w.requests));
  return {
    walletClient,
    publicClient,
    writes,
    estimates,
    estimateAccounts,
    estimateCalls: () => estimateCalls,
    sizeOf,
    sizes,
  };
}

const gasCtx = (fake: ReturnType<typeof makeGasCtx>, extra: Record<string, unknown> = {}) => ({
  walletClient: fake.walletClient as never,
  publicClient: fake.publicClient as never,
  easAddress: EAS_ADDRESS,
  account: ACCOUNT as never,
  estimateRetryDelaysMs: [0, 0],
  ...extra,
});

const sevenInOneLayer = () => [
  plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
  ...["m", "k1", "p1", "k2", "p2", "k3", "p3"].map(ref =>
    plan({ ref, layer: 2, schema: ref.startsWith("p") ? SCHEMA_C : SCHEMA_B, refUID: { ref: "DATA" } }),
  ),
];

/** Every write carries the explicit limit: the estimate + 20%, never above 2^24. */
function assertPolicyGas(fake: ReturnType<typeof makeGasCtx>, perAttestation: bigint) {
  for (const w of fake.writes) {
    assert.equal(w.gas, policyGasLimit(perAttestation * BigInt(fake.sizeOf(w.requests))));
    assert.ok(w.gas! <= MAX_TX_GAS_LIMIT);
  }
}

test("submitLayered makes no estimate call and sends no gas limit when no gas ceiling is set", async () => {
  const fake = makeGasCtx(9_000_000n);
  await submitLayered(sevenInOneLayer(), { ...gasCtx(fake) });
  assert.equal(fake.estimateCalls(), 0);
  assert.deepEqual(fake.sizes(), [1, 7], "one transaction per layer");
  assert.ok(
    fake.writes.every(w => !w.hasGasKey),
    "the wallet picks the limit",
  );
});

test("submitLayered keeps a layer whole at or under the ceiling and sends it with the padded limit", async () => {
  const fake = makeGasCtx(2_000_000n);
  await submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 14_000_000n })); // exactly the 7-record estimate
  assert.deepEqual(fake.sizes(), [1, 7]);
  assert.deepEqual(
    fake.writes.map(w => w.gas),
    [2_400_000n, MAX_TX_GAS_LIMIT], // 14M + 20% = 16.8M, held at 2^24
  );
});

test("submitLayered halves a layer above the ceiling and threads every part's UIDs", async () => {
  const fake = makeGasCtx(2_400_000n);
  const onLayer: { layer: number; refs: string[] }[] = [];
  const progress: string[] = [];
  const resolved = await submitLayered(
    [...sevenInOneLayer(), plan({ ref: "pin", layer: 3, schema: SCHEMA_A, refUID: { ref: "p3" } })],
    gasCtx(fake, {
      maxTxGas: 15_000_000n, // 7 × 2.4M = 16.8M is over; 4 × 2.4M = 9.6M is under
      onLayer: (e: { layer: number; minted: { ref: string }[] }) =>
        onLayer.push({ layer: e.layer, refs: e.minted.map(m => m.ref) }),
      onProgress: (m: string) => progress.push(m),
    }),
  );

  assert.deepEqual(fake.sizes(), [1, 4, 3, 1], "DATA, then the layer as 4 + 3, then the next layer");
  assertPolicyGas(fake, 2_400_000n);
  // Parts follow plan order; inside a part the refs follow the grouped (by schema) order.
  assert.deepEqual(onLayer, [
    { layer: 1, refs: ["DATA"] },
    { layer: 2, refs: ["m", "k1", "k2", "p1"] },
    { layer: 2, refs: ["p2", "p3", "k3"] },
    { layer: 3, refs: ["pin"] },
  ]);
  assert.equal(new Set(resolved.values()).size, 9, "every ref has its own UID");
  // The next layer's refUID is the UID minted for p3 in the SECOND part.
  const lastRequest = fake.writes[3].requests[0].data[0] as { refUID: `0x${string}` };
  assert.equal(lastRequest.refUID, resolved.get("p3"));
  assert.ok(progress.includes("Submitting layer 2 (part 1): 4 of 7 attestations…"));
  assert.ok(progress.includes("Submitting layer 2 (part 2): 3 of 7 attestations…"));
});

test("submitLayered keeps halving until every part fits, and odd splits stay in plan order", async () => {
  const even = makeGasCtx(6_000_000n);
  await submitLayered(
    ["a", "b", "c", "d"].map(ref => plan({ ref, layer: 1, schema: SCHEMA_A })),
    gasCtx(even, { maxTxGas: 15_000_000n }), // two fit (12M), three do not
  );
  assert.deepEqual(even.sizes(), [2, 2]);
  assertPolicyGas(even, 6_000_000n);

  // Five, one at a time: [a b c][d e] → [a b][c] → [a][b] … sent a, b, c, d, e.
  const odd = makeGasCtx(6_000_000n);
  const order: string[] = [];
  await submitLayered(
    ["a", "b", "c", "d", "e"].map(ref => plan({ ref, layer: 1, schema: SCHEMA_A })),
    gasCtx(odd, {
      maxTxGas: 7_000_000n,
      onLayer: (e: { minted: { ref: string }[] }) => order.push(...e.minted.map(m => m.ref)),
    }),
  );
  assert.deepEqual(odd.sizes(), [1, 1, 1, 1, 1]);
  assert.deepEqual(order, ["a", "b", "c", "d", "e"]);
  assertPolicyGas(odd, 6_000_000n);
});

test("submitLayered estimates as the account that will send", async () => {
  const fake = makeGasCtx(1_000_000n);
  await submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n }));
  assert.equal(fake.estimateAccounts.length, 2);
  assert.ok(fake.estimateAccounts.every(a => a === ACCOUNT));
});

test("submitLayered sends a single attestation between the split target and 15,978,300, at 2^24", async () => {
  for (const estimate of [15_500_000n, 15_978_300n]) {
    const fake = makeGasCtx(estimate);
    await submitLayered([plan({ ref: "big", layer: 1, schema: SCHEMA_A })], gasCtx(fake, { maxTxGas: 15_000_000n }));
    assert.deepEqual(fake.sizes(), [1]);
    assert.equal(fake.writes[0].gas, MAX_TX_GAS_LIMIT);
  }
});

test("submitLayered refuses a single attestation above 15,978,300 (5% headroom under 2^24) without sending it", async () => {
  for (const estimate of [15_978_301n, 20_000_000n]) {
    const fake = makeGasCtx(estimate);
    await assert.rejects(
      submitLayered([plan({ ref: "huge", layer: 1, schema: SCHEMA_A })], gasCtx(fake, { maxTxGas: 15_000_000n })),
      (e: unknown) =>
        e instanceof LayeredWriteError &&
        e.txHash === undefined &&
        e.message ===
          `submitLayered: layer 1 was not sent (attestation 'huge' alone needs about ${estimate} gas, more than can ` +
            "be sent safely in one transaction: at most 15,978,300 leaves 5% headroom under 2^24. One attestation " +
            "cannot be split).",
    );
    assert.equal(fake.writes.length, 0);
  }
});

test("submitLayered splits a batch over the headroom cap even when a chain's split target is higher", async () => {
  const fake = makeGasCtx(8_000_000n);
  await submitLayered(
    ["a", "b"].map(ref => plan({ ref, layer: 1, schema: SCHEMA_A })),
    gasCtx(fake, { maxTxGas: 16_000_000n }), // 16M is over 15,978,300
  );
  assert.deepEqual(fake.sizes(), [1, 1]);
});

test("submitLayered stops, without sending or splitting, when the node names a revert reason", async () => {
  const fake = makeGasCtx(1_000_000n, { estimateError: size => (size === 7 ? namedRevert() : undefined) });
  await assert.rejects(
    submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n })),
    (e: unknown) =>
      e instanceof LayeredWriteError &&
      e.layer === 2 &&
      e.landed.has("DATA") &&
      e.message === "submitLayered: layer 2 was not sent (the node says it would revert: Indexer: bad parent).",
  );
  assert.deepEqual(fake.sizes(), [1], "only layer 1 went out");
  assert.equal(fake.estimateCalls(), 2, "the named revert was not asked again or split");
});

test("submitLayered halves a batch the node says reverts without a reason", async () => {
  // A node's estimate cap hit inside a resolver looks like a bare revert.
  const fake = makeGasCtx(1_000_000n, { estimateError: size => (size > 4 ? bareRevert() : undefined) });
  await submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n }));
  assert.deepEqual(fake.sizes(), [1, 4, 3]);
  assertPolicyGas(fake, 1_000_000n);
});

test("submitLayered asks an unavailable node twice more, then halves the batch", async () => {
  const fake = makeGasCtx(1_000_000n, { estimateError: size => (size === 7 ? unavailable() : undefined) });
  await submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n }));
  assert.deepEqual(fake.sizes(), [1, 4, 3]);
  // DATA (1) + the 7-record batch three times + the two halves.
  assert.equal(fake.estimateCalls(), 6);
});

test("submitLayered stops on a single attestation the node will not estimate", async () => {
  for (const [failure, text] of [
    [unavailable, /\(gas estimate failed: HTTP request failed \(HTTP 429\): rate limited\)\.$/],
    [bareRevert, /\(the node says it would revert and gives no reason\)\.$/],
  ] as const) {
    const fake = makeGasCtx(1_000_000n, { estimateError: () => failure() });
    await assert.rejects(
      submitLayered([plan({ ref: "one", layer: 1, schema: SCHEMA_A })], gasCtx(fake, { maxTxGas: 15_000_000n })),
      (e: unknown) => e instanceof LayeredWriteError && e.landed.size === 0 && text.test(e.message),
    );
    assert.equal(fake.writes.length, 0);
  }
});

test("submitLayered stops, without splitting, when the account cannot pay", async () => {
  const fake = makeGasCtx(1_000_000n, { estimateError: () => unfunded() });
  await assert.rejects(
    submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n })),
    (e: unknown) =>
      e instanceof LayeredWriteError &&
      e.message ===
        "submitLayered: layer 1 was not sent (the account cannot pay for it: insufficient funds for gas * price " +
          "+ value: balance 0, tx cost 1, overshot 1).",
  );
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.estimateCalls(), 1);
});

test("submitLayered reports the parts that landed when a later part of the layer fails", async () => {
  // Writes: DATA (1), layer 2 part 1 (2), layer 2 part 2 (3) ← rejected in the wallet.
  const fake = makeGasCtx(2_400_000n, { failWriteAt: 3 });
  await assert.rejects(
    submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n })),
    (e: unknown) =>
      e instanceof LayeredWriteError &&
      e.layer === 2 &&
      /layer 2 \(part 2\) was not sent \(user rejected\)/.test(e.message) &&
      ["DATA", "m", "k1", "p1", "k2"].every(ref => e.landed.has(ref)) &&
      !e.landed.has("p2"),
  );
  assert.deepEqual(fake.sizes(), [1, 4]);
});

test("submitLayered checks for cancellation before each part of a split layer", async () => {
  const fake = makeGasCtx(2_400_000n);
  await assert.rejects(
    submitLayered(
      sevenInOneLayer(),
      gasCtx(fake, {
        maxTxGas: 15_000_000n,
        isCancelled: () => fake.writes.length === 2, // after DATA and the first part
      }),
    ),
    (e: unknown) => e instanceof Error && e.message === SUBMIT_CANCELLED,
  );
  assert.deepEqual(fake.sizes(), [1, 4]);
});

test("submitLayered honours a Stop pressed while the estimate was in flight", async () => {
  let stopped = false;
  const fake = makeGasCtx(1_000_000n, { onEstimate: () => (stopped = true) });
  await assert.rejects(
    submitLayered(
      [plan({ ref: "one", layer: 1, schema: SCHEMA_A })],
      gasCtx(fake, { maxTxGas: 15_000_000n, isCancelled: () => stopped }),
    ),
    (e: unknown) => e instanceof Error && e.message === SUBMIT_CANCELLED,
  );
  assert.equal(fake.estimateCalls(), 1);
  assert.equal(fake.writes.length, 0, "no wallet prompt after the Stop");
});

// A record that cannot go out stops its layer with NONE of the layer sent: every part is
// estimated before the first is sent. Behind viem's fallback transport a named revert can
// arrive looking "unavailable" (the last endpoint's 429 wins), so the batch is split; the
// parts without the record then estimate fine, and must still not be sent.
test("submitLayered sends none of a layer when one record in it cannot go out, however the node words it", async () => {
  const layer = () => [
    plan({ ref: "DATA", layer: 1, schema: SCHEMA_A }),
    ...["m", "k1", "p1", "k2", "p2", "k3"].map(ref =>
      plan({ ref, layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" } }),
    ),
    plan({ ref: "bad", layer: 2, schema: SCHEMA_B, refUID: { ref: "DATA" }, data: BAD }),
  ];
  for (const [failure, text] of [
    [namedRevert, "(the node says it would revert: Indexer: bad parent)."],
    [unavailable, "(gas estimate failed: HTTP request failed (HTTP 429): rate limited)."],
  ] as const) {
    const fake = makeGasCtx(1_000_000n, {
      estimateError: (_size, _call, requests) => (holdsBad(requests) ? failure() : undefined),
    });
    await assert.rejects(
      submitLayered(layer(), gasCtx(fake, { maxTxGas: 15_000_000n })),
      (e: unknown) =>
        e instanceof LayeredWriteError &&
        e.layer === 2 &&
        e.message === `submitLayered: layer 2 was not sent ${text}` &&
        e.landed.has("DATA") &&
        !e.landed.has("m"),
    );
    assert.deepEqual(fake.sizes(), [1], `only layer 1 went out (${text})`);
  }
});

test("submitLayered estimates every part of a split layer before it sends the first", async () => {
  const events: string[] = [];
  const fake = makeGasCtx(2_400_000n, { onEstimate: () => events.push("estimate") });
  const write = fake.walletClient.writeContract;
  fake.walletClient.writeContract = async args => {
    events.push("send");
    return write(args);
  };
  await submitLayered(sevenInOneLayer(), gasCtx(fake, { maxTxGas: 15_000_000n }));
  // Layer 1: estimate, send. Layer 2: the whole layer (over), its two halves, then both sends.
  assert.deepEqual(events, ["estimate", "send", "estimate", "estimate", "estimate", "send", "send"]);
  assert.deepEqual(fake.sizes(), [1, 4, 3]);
});
