/**
 * Test support: the error objects viem really throws for an estimate the node
 * refuses. Each one is produced by running viem's own `http` transport against a
 * stubbed `fetch` that answers with a raw JSON-RPC reply, so a classifier test sees
 * exactly what production sees (wrapping, `cause` chain, messages). A hand-built
 * `new Error("fetch failed")` does not: it passes tests a real 429 would fail.
 *
 * Every classifier or estimate-failure test should take its errors from here.
 * Not used by the app.
 */
import { createPublicClient, encodeErrorResult, http, parseAbi } from "viem";

/** What the stubbed endpoint answers to `eth_estimateGas`. */
export type RpcReply =
  | { readonly error: { readonly code: number; readonly message: string; readonly data?: `0x${string}` } }
  | { readonly status: number; readonly body: string; readonly json?: true }
  | { readonly hang: true };

const reasonData = (reason: string) =>
  encodeErrorResult({ abi: parseAbi(["error Error(string)"]), errorName: "Error", args: [reason] });

/** A `require(false, reason)` / `Error(string)` revert: code 3 with ABI-encoded reason data. */
export const namedRevertReply = (reason: string): RpcReply => ({
  error: { code: 3, message: `execution reverted: ${reason}`, data: reasonData(reason) },
});

/** Replies seen from geth-style nodes and HTTP endpoints. */
export const RPC_REPLIES = {
  /** A resolver `require` / `Error(string)`: code 3 with ABI-encoded reason data. */
  namedRevert: namedRevertReply("Indexer: bad parent"),
  /** A custom error the ABI does not list: code 3 with only a selector. */
  customError: { error: { code: 3, message: "execution reverted", data: "0xdeadbeef" } },
  /** A revert with no data (geth's answer for an empty revert, and for a cap hit inside a call). */
  bareRevert: { error: { code: -32000, message: "execution reverted" } },
  /** The node's own estimate cap at the top level. */
  gasCap: { error: { code: -32000, message: "gas required exceeds allowance (16777216)" } },
  /** The account cannot pay. */
  unfunded: {
    error: { code: -32000, message: "insufficient funds for gas * price + value: balance 0, tx cost 1, overshot 1" },
  },
  /** A node's internal error. */
  internal: { error: { code: -32603, message: "Internal error" } },
  /** A rate limit. */
  rateLimited: { status: 429, body: "rate limited" },
  /** A rate limit answered as a JSON-RPC error on HTTP 429 (Alchemy's shape). */
  rateLimitedRpc: {
    status: 429,
    json: true,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: { code: 429, message: "Your app has exceeded its compute units per second capacity." },
    }),
  },
  /** A rate limit answered as a JSON-RPC error on HTTP 200 (Infura's -32005). */
  limitExceeded: { error: { code: -32005, message: "daily request count exceeded, request rate limited" } },
  /** No answer at all (the transport's timeout fires). */
  timeout: { hang: true },
} as const satisfies Record<string, RpcReply>;

export type RpcReplyName = keyof typeof RPC_REPLIES;

const MULTI_ATTEST_ABI = parseAbi(["function multiAttest(uint256 x) payable returns (bytes32[])"]);
const ACCOUNT = "0x00000000000000000000000000000000000000a5";

/**
 * The error viem throws when the node answers `reply` to an estimate:
 * `contract` = `estimateContractGas` (multiAttest, MIRROR attest), `deploy` =
 * `estimateGas` with creation code (chunk and manager deploys).
 */
export async function viemEstimateError(reply: RpcReply, path: "contract" | "deploy"): Promise<Error> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if ("hang" in reply) {
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
      );
    }
    if ("status" in reply) {
      const headers = reply.json ? { "content-type": "application/json" } : undefined;
      return new Response(reply.body, { status: reply.status, headers });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: reply.error }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const client = createPublicClient({ transport: http("http://rpc.invalid", { retryCount: 0, timeout: 50 }) });
    if (path === "contract") {
      await client.estimateContractGas({
        address: "0x00000000000000000000000000000000000000ee",
        abi: MULTI_ATTEST_ABI,
        functionName: "multiAttest",
        args: [1n],
        account: ACCOUNT,
      });
    } else {
      await client.estimateGas({ account: ACCOUNT, data: "0x6000" });
    }
  } catch (e) {
    return e as Error;
  } finally {
    globalThis.fetch = realFetch;
  }
  throw new Error("viemEstimateError: the stubbed estimate did not fail");
}

/** Every reply, on both paths, keyed `${name}/${path}`. */
export async function allViemEstimateErrors(): Promise<Record<`${RpcReplyName}/${"contract" | "deploy"}`, Error>> {
  const out: Record<string, Error> = {};
  for (const name of Object.keys(RPC_REPLIES) as RpcReplyName[]) {
    for (const path of ["contract", "deploy"] as const) {
      out[`${name}/${path}`] = await viemEstimateError(RPC_REPLIES[name], path);
    }
  }
  return out as Record<`${RpcReplyName}/${"contract" | "deploy"}`, Error>;
}
