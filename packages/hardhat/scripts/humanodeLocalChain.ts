/**
 * A LOCAL chain that behaves like Humanode in the ways a deploy can trip over. Never a real network.
 *
 *   yarn chain:humanode-local [--port 8571] [--chain-id 14853] [--anvil-port <port + 10000>]
 *
 * It runs Foundry's anvil on a private port, produces the blocks itself, and serves the chain on
 * --port through a filter, because anvil alone cannot do this:
 *   - Shanghai EVM (PUSH0 yes; MCOPY / TSTORE / TLOAD invalid), 60,000,000 block gas limit.
 *   - The base fee is FIXED. anvil has no flag for that (its base fee floats under EIP-1559), so anvil
 *     runs with --no-mining and this script sets the next block's base fee immediately before every
 *     block it mines, then checks the mined block. Default 715,000 gwei (HUMANODE_BASE_FEE_GWEI).
 *   - Nobody else may mine. The filter answers "method not found" to evm_*, anvil_* and hardhat_*
 *     calls, as a real node would — otherwise a tool that calls evm_mine after sending (hardhat-deploy
 *     does) mines a block at anvil's own, lower, base fee.
 *   - Between blocks the node quotes the NEXT base fee below the fixed one (eth_gasPrice and
 *     eth_feeHistory say about 625,625 gwei), much as Humanode's eth_feeHistory quotes 625,000. A
 *     transaction priced from those quotes is never mined here; the script says so.
 *   - One transaction may carry at most 52,000,000 gas. The filter refuses a higher gas limit when
 *     the transaction is sent (eth_sendTransaction, or a decoded eth_sendRawTransaction), as Humanode
 *     does; one that reaches the pool another way (anvil's own port) is dropped and reported.
 *   - eth_getLogs over more than 10,000 blocks fails (on Humanode it times out), and there is no
 *     eth_simulateV1.
 *   - No EAS, SchemaRegistry, CreateX, Multicall3 or Arachnid CREATE2 proxy. The Safe singleton
 *     factory IS on both Humanode chains, so its runtime code is put at its address.
 *
 * Accounts are anvil's built-in dev accounts, 1,000,000 native each; eth_sendTransaction signs with
 * them. anvil's own output is discarded: its banner prints the dev private keys.
 */
import { ChildProcess, spawn } from "child_process";
import http from "http";
import { JsonRpcProvider, Network, Transaction } from "ethers";
import {
  HUMANODE_BASE_FEE_GWEI,
  HUMANODE_TESTNET5_CHAIN_ID,
  HUMANODE_TX_GAS_LIMIT,
  PREREQUISITE_CHAIN_IDS,
  SAFE_SINGLETON_FACTORY,
  SAFE_SINGLETON_FACTORY_RUNTIME_CODE,
} from "../deploy-lib/addresses";
import { positiveIntEnvOr } from "../env";

const BLOCK_GAS_LIMIT = 60_000_000;
const MAX_LOG_RANGE = 10_000;
const POLL_MS = 100;

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const value = Number(process.argv[i + 1]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`--${name} needs a positive integer`);
  return value;
}

const port = arg("port", 8571);
const anvilPort = arg("anvil-port", port + 10_000);
const chainId = arg("chain-id", HUMANODE_TESTNET5_CHAIN_ID);
if (!PREREQUISITE_CHAIN_IDS.includes(chainId)) {
  throw new Error(`--chain-id must be a Humanode chain id (${PREREQUISITE_CHAIN_IDS.join(" or ")})`);
}
const baseFee = BigInt(positiveIntEnvOr("HUMANODE_BASE_FEE_GWEI", HUMANODE_BASE_FEE_GWEI)) * 1_000_000_000n;
const baseFeeHex = `0x${baseFee.toString(16)}`;

const log = (line: string) => console.log(`[humanode-local] ${line}`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let anvil: ChildProcess | undefined;
// Whatever ends this process, anvil must not outlive it.
process.on("exit", () => anvil?.kill());

interface RpcRequest {
  jsonrpc: string;
  id: unknown;
  method: string;
  params?: unknown[];
}

function postToAnvil(body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: anvilPort, method: "POST", headers: { "content-type": "application/json" } },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Why this node refuses a request a bare anvil would serve, or undefined to pass it on. */
async function refusal(
  request: RpcRequest,
  provider: JsonRpcProvider,
): Promise<{ code: number; message: string } | undefined> {
  if (/^(evm|anvil|hardhat)_/.test(request.method) || request.method === "eth_simulateV1") {
    return { code: -32601, message: `the method ${request.method} does not exist/is not available` };
  }
  const overCap = (gas: bigint) =>
    gas > BigInt(HUMANODE_TX_GAS_LIMIT)
      ? { code: -32000, message: `gas limit ${gas} is above the ${HUMANODE_TX_GAS_LIMIT} per-transaction cap` }
      : undefined;
  if (request.method === "eth_sendTransaction") {
    const gas = (request.params?.[0] as { gas?: string } | undefined)?.gas;
    if (gas !== undefined) return overCap(BigInt(gas));
  }
  if (request.method === "eth_sendRawTransaction") {
    let gasLimit: bigint;
    try {
      gasLimit = Transaction.from(String(request.params?.[0])).gasLimit;
    } catch {
      return undefined; // not decodable: anvil gives its own error
    }
    return overCap(gasLimit);
  }
  if (request.method === "eth_getLogs") {
    const filter = (request.params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string; blockHash?: string };
    if (filter.blockHash) return undefined;
    const latest = await provider.getBlockNumber();
    const height = (tag: string | undefined) => (tag === "earliest" ? 0 : tag?.startsWith("0x") ? Number(tag) : latest);
    if (height(filter.toBlock) - height(filter.fromBlock) > MAX_LOG_RANGE) {
      return {
        code: -32601,
        message: `eth_getLogs over more than ${MAX_LOG_RANGE} blocks is refused (Humanode times out)`,
      };
    }
  }
  return undefined;
}

async function answer(request: RpcRequest, provider: JsonRpcProvider): Promise<unknown> {
  const error = await refusal(request, provider);
  if (error) return { jsonrpc: "2.0", id: request.id ?? null, error };
  return JSON.parse(await postToAnvil(JSON.stringify(request)));
}

function serve(provider: JsonRpcProvider): Promise<void> {
  const server = http.createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
    if (req.method !== "POST") {
      res.writeHead(req.method === "OPTIONS" ? 204 : 405, cors).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcRequest | RpcRequest[];
        const result = Array.isArray(body)
          ? await Promise.all(body.map(r => answer(r, provider)))
          : await answer(body, provider);
        res.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, cors).end(String(err));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}

interface PoolTx {
  hash: string;
  gas: string;
  gasPrice?: string;
  maxFeePerGas?: string;
}

async function main() {
  anvil = spawn(
    "anvil",
    [
      ...["--hardfork", "shanghai"],
      ...["--chain-id", String(chainId)],
      ...["--port", String(anvilPort)],
      ...["--block-base-fee-per-gas", baseFee.toString()],
      ...["--gas-limit", String(BLOCK_GAS_LIMIT)],
      ...["--balance", "1000000"],
      "--disable-default-create2-deployer",
      "--disable-min-priority-fee",
      "--no-mining",
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  anvil.on("exit", code => {
    log(`anvil exited (${code})`);
    process.exit(code ?? 1);
  });
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGHUP", () => process.exit(0)); // a closed terminal must not leave anvil running

  // This script talks to anvil directly; everyone else goes through the filter on --port.
  const provider = new JsonRpcProvider(`http://127.0.0.1:${anvilPort}`, Network.from(chainId), {
    staticNetwork: true,
    batchMaxCount: 1,
  });
  for (let i = 0; ; i++) {
    try {
      if (Number(await provider.send("eth_chainId", [])) === chainId) break;
      throw new Error(`port ${anvilPort} answers with another chain id — is something else listening there?`);
    } catch (err) {
      if (i === 100) throw err;
      await sleep(POLL_MS);
    }
  }

  await provider.send("anvil_setCode", [SAFE_SINGLETON_FACTORY, SAFE_SINGLETON_FACTORY_RUNTIME_CODE]);
  await serve(provider);
  log(`chain ${chainId} on http://127.0.0.1:${port} — pid ${process.pid} (anvil pid ${anvil.pid}, port ${anvilPort})`);
  log(`base fee fixed at ${baseFee / 1_000_000_000n} gwei; Safe singleton factory at ${SAFE_SINGLETON_FACTORY}`);

  const reported = new Set<string>();
  for (;;) {
    const pool = (await provider.send("txpool_content", [])) as {
      pending: Record<string, Record<string, PoolTx>>;
    };
    let includable = 0;
    for (const tx of Object.values(pool.pending).flatMap(byNonce => Object.values(byNonce))) {
      if (BigInt(tx.gas) > BigInt(HUMANODE_TX_GAS_LIMIT)) {
        await provider.send("anvil_dropTransaction", [tx.hash]);
        log(
          `DROPPED ${tx.hash}: gas limit ${BigInt(tx.gas)} is above the ${HUMANODE_TX_GAS_LIMIT} per-transaction cap`,
        );
        continue;
      }
      const bid = BigInt(tx.maxFeePerGas ?? tx.gasPrice ?? "0x0");
      if (bid >= baseFee) {
        includable++;
      } else if (!reported.has(tx.hash)) {
        reported.add(tx.hash);
        log(`STUCK ${tx.hash}: bids ${bid} wei, below the base fee ${baseFee} — it will never be mined`);
      }
    }
    if (includable === 0) {
      await sleep(POLL_MS);
      continue;
    }
    await provider.send("anvil_setNextBlockBaseFeePerGas", [baseFeeHex]);
    await provider.send("evm_mine", []);
    const block = (await provider.send("eth_getBlockByNumber", ["latest", false])) as {
      number: string;
      baseFeePerGas: string;
      gasUsed: string;
      transactions: string[];
    };
    if (BigInt(block.baseFeePerGas) !== baseFee) {
      throw new Error(`block ${Number(block.number)} has base fee ${BigInt(block.baseFeePerGas)}, not ${baseFee}`);
    }
    log(`block ${Number(block.number)}: ${block.transactions.length} tx, gas ${Number(block.gasUsed)}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
