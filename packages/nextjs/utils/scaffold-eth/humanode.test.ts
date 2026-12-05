import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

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

// A stand-in Humanode Testnet 5 node over real HTTP, for the burner's own transport. It answers
// what viem asks while preparing and sending a transaction, and keeps every raw transaction.
const BASE_FEE = 715_000n * 10n ** 9n; // 715,000 gwei, Humanode's fixed base fee on 2026-12-04
const rawTransactions: string[] = [];
const node = createServer((req, res) => {
  let body = "";
  req.on("data", chunk => (body += chunk));
  req.on("end", () => {
    const call = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
    const answers: Record<string, unknown> = {
      eth_chainId: "0x3a05",
      eth_getTransactionCount: "0x0",
      eth_estimateGas: "0x5208",
      eth_maxPriorityFeePerGas: "0x0",
      eth_gasPrice: `0x${BASE_FEE.toString(16)}`,
      eth_getBlockByNumber: { number: "0x10", baseFeePerGas: `0x${BASE_FEE.toString(16)}` },
    };
    if (call.method === "eth_sendRawTransaction") rawTransactions.push(call.params?.[0] as string);
    const result = call.method === "eth_sendRawTransaction" ? `0x${"ab".repeat(32)}` : (answers[call.method] ?? null);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  });
});
await new Promise<void>(resolve => node.listen(0, "127.0.0.1", resolve));
after(() => node.close());

process.env.NEXT_PUBLIC_ENABLE_HUMANODE = "true";
process.env.NEXT_PUBLIC_HUMANODE_TESTNET5_RPC_URL = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;

const { HumanodeFeePinError, humanodeFeeFields, isHumanodeChainId, pinHumanodeFees, withHumanodeFeePin } = await import(
  "./humanode.ts"
);
const { default: scaffoldConfig } = await import("../../scaffold.config.ts");
const { chainAwareBurner } = await import("../../services/web3/chainAwareBurnerWallet.ts");
const { createWalletClient, custom, parseTransaction } = await import("viem");

const BASE_FEE_HEX = `0x${BASE_FEE.toString(16)}` as const;
const TO = "0x000000000000000000000000000000000000dEaD";
const FROM = "0x00000000000000000000000000000000000000F1";

type Call = { method: string; params?: unknown };

/** An injected-wallet stand-in: records every request and answers like a wallet on `chainId`. */
function walletProvider(chainId: number, block: unknown = { baseFeePerGas: BASE_FEE_HEX }) {
  const calls: Call[] = [];
  const provider = {
    marker: "real provider",
    async request(call: Call) {
      calls.push(call);
      if (call.method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (call.method === "eth_accounts" || call.method === "eth_requestAccounts") return [FROM];
      if (call.method === "eth_getBlockByNumber") return block;
      if (call.method === "eth_sendTransaction") return `0x${"cd".repeat(32)}`;
      throw new Error(`unexpected ${call.method}`);
    },
  };
  return { provider, calls };
}

const sentTransaction = (calls: Call[]) =>
  (calls.find(call => call.method === "eth_sendTransaction")?.params as Record<string, unknown>[] | undefined)?.[0];

test("the two Humanode chain ids, and nothing else, are Humanode", () => {
  assert.equal(isHumanodeChainId(14853), true);
  assert.equal(isHumanodeChainId(5234), true);
  for (const other of [1, 31337, 26001993, 11155111, undefined]) assert.equal(isHumanodeChainId(other), false);
});

test("the fee choice is the latest block's base fee as the cap and no tip", () => {
  assert.deepEqual(humanodeFeeFields(BASE_FEE_HEX), {
    type: "0x2",
    maxFeePerGas: BASE_FEE_HEX,
    maxPriorityFeePerGas: "0x0",
  });
  // A quantity with leading zeros is normalised rather than passed on.
  assert.equal(humanodeFeeFields(`0x000${BASE_FEE.toString(16)}`).maxFeePerGas, BASE_FEE_HEX);
});

test("no base fee means no fee choice", () => {
  for (const missing of [undefined, null, "", "0x", 715, "715000"]) {
    assert.throws(() => humanodeFeeFields(missing), HumanodeFeePinError);
  }
});

test("pinning replaces the caller's fees and drops a legacy gasPrice", () => {
  const pinned = pinHumanodeFees(
    {
      from: FROM,
      to: TO,
      data: "0x12",
      gas: "0x5208",
      gasPrice: "0x1",
      maxFeePerGas: "0x2",
      maxPriorityFeePerGas: "0x3",
    },
    BASE_FEE_HEX,
  );
  assert.deepEqual(pinned, {
    from: FROM,
    to: TO,
    data: "0x12",
    gas: "0x5208",
    type: "0x2",
    maxFeePerGas: BASE_FEE_HEX,
    maxPriorityFeePerGas: "0x0",
  });
});

test("a wallet client's send on Humanode reaches the wallet with the pinned fees", async () => {
  const { provider, calls } = walletProvider(14853);
  const client = createWalletClient({ account: FROM, transport: custom(withHumanodeFeePin(provider)) });
  await client.sendTransaction({ chain: null, to: TO, value: 1n, gasPrice: 1n });
  const sent = sentTransaction(calls);
  assert.ok(sent, "the transaction reached the wallet");
  assert.equal(sent.maxFeePerGas, BASE_FEE_HEX);
  assert.equal(sent.maxPriorityFeePerGas, "0x0");
  assert.equal(sent.type, "0x2");
  assert.equal("gasPrice" in sent, false);
  assert.equal(sent.to, TO);
  assert.equal(sent.value, "0x1");
});

test("a send on any other chain reaches the wallet untouched", async () => {
  const { provider, calls } = walletProvider(11155111);
  const client = createWalletClient({ account: FROM, transport: custom(withHumanodeFeePin(provider)) });
  await client.sendTransaction({ chain: null, to: TO, value: 1n });
  const sent = sentTransaction(calls);
  assert.ok(sent);
  assert.equal("maxFeePerGas" in sent, false);
  assert.equal("maxPriorityFeePerGas" in sent, false);
  assert.equal(
    calls.some(call => call.method === "eth_getBlockByNumber"),
    false,
  );
});

test("a Humanode block with no base fee stops the send before the wallet sees it", async () => {
  const { provider, calls } = walletProvider(14853, { number: "0x10" });
  const client = createWalletClient({ account: FROM, transport: custom(withHumanodeFeePin(provider)) });
  await assert.rejects(client.sendTransaction({ chain: null, to: TO, value: 1n }), /no base fee/);
  assert.equal(sentTransaction(calls), undefined);
});

test("the wrapper passes everything else through to the real provider", async () => {
  const { provider } = walletProvider(14853);
  const pinned = withHumanodeFeePin(provider);
  assert.equal(pinned.marker, "real provider");
  assert.deepEqual(await pinned.request({ method: "eth_accounts" }), [FROM]);
  assert.equal(withHumanodeFeePin(provider), pinned, "one wrapper per provider");
  assert.equal(withHumanodeFeePin(undefined), undefined);
});

test("the burner signs a Humanode transaction at the pinned fees (real HTTP node)", async () => {
  const humanode = scaffoldConfig.targetNetworks.find(chain => chain.id === 14853);
  assert.ok(humanode, "NEXT_PUBLIC_ENABLE_HUMANODE=true adds Testnet 5 to the networks");
  assert.equal(humanode.nativeCurrency.symbol, "eHMND");

  const send = async (pin: boolean) => {
    const connector = chainAwareBurner()({ chains: [humanode], emitter: { emit: () => {} } } as any);
    const burner = (await connector.getProvider({ chainId: humanode.id })) as {
      request(args: { method: string; params?: unknown }): Promise<any>;
    };
    const provider = pin ? withHumanodeFeePin(burner) : burner;
    const [account] = (await provider.request({ method: "eth_accounts" })) as `0x${string}`[];
    const client = createWalletClient({ account, chain: humanode, transport: custom(provider) });
    const before = rawTransactions.length;
    await client.sendTransaction({ to: TO, value: 1n });
    assert.equal(rawTransactions.length, before + 1);
    return parseTransaction(rawTransactions[before] as `0x${string}`);
  };

  const pinned = await send(true);
  assert.equal(pinned.type, "eip1559");
  assert.equal(pinned.chainId, 14853);
  assert.equal(pinned.maxFeePerGas, BASE_FEE);
  // A zero tip is RLP-encoded as empty bytes, which viem's parser leaves out of the result.
  assert.equal(pinned.maxPriorityFeePerGas ?? 0n, 0n);

  // Without the pin, viem prices the burner's transaction itself: base fee × 1.2.
  const unpinned = await send(false);
  assert.equal(unpinned.maxFeePerGas, (BASE_FEE * 12n) / 10n);
});

test("without the flag, the Explorer offers no Humanode network", async () => {
  // scaffold.config.ts is read once per process, so ask a fresh process.
  const { execFileSync } = await import("node:child_process");
  const script = `
    const { registerHooks } = await import("node:module");
    registerHooks({ resolve(s, c, next) {
      if (s.startsWith("~~/")) return { url: new URL("./" + s.slice(3) + ".ts", ${JSON.stringify(
        new URL("../../", import.meta.url).href,
      )}).href, shortCircuit: true };
      return next(s, c);
    } });
    const { default: config } = await import(${JSON.stringify(new URL("../../scaffold.config.ts", import.meta.url).href)});
    console.log(JSON.stringify(config.targetNetworks.map(chain => chain.id)));
  `;
  const env = { ...process.env };
  delete env.NEXT_PUBLIC_ENABLE_HUMANODE;
  const ids = JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }).trim(),
  ) as number[];
  assert.ok(ids.includes(11155111));
  assert.equal(ids.includes(14853), false);
  assert.equal(ids.includes(5234), false);
});
