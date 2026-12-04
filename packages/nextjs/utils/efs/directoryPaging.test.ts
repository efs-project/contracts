import assert from "node:assert/strict";
import { test } from "node:test";
import { BaseError, ContractFunctionRevertedError, HttpRequestError, encodeErrorResult, parseAbi } from "viem";

const { INVALID_OFFSET_SELECTOR, isPastEndOfDirectory } = await import("./directoryPaging.ts");

const INDEXER_ERRORS = parseAbi(["error InvalidOffset()", "error NotFound()"]);
const VIEW_ABI = parseAbi([
  "function getDirectoryPage(bytes32,uint256,uint256,bytes32,bytes32) view returns (bytes32[])",
]);

const invalidOffsetData = encodeErrorResult({ abi: INDEXER_ERRORS, errorName: "InvalidOffset" });
const notFoundData = encodeErrorResult({ abi: INDEXER_ERRORS, errorName: "NotFound" });

test("the selector is the one the indexer reverts with", () => {
  assert.equal(invalidOffsetData, INVALID_OFFSET_SELECTOR);
});

test("an InvalidOffset revert decoded by an ABI that declares it is the end of the folder", () => {
  const reverted = new ContractFunctionRevertedError({
    abi: INDEXER_ERRORS,
    data: invalidOffsetData,
    functionName: "getChildren",
  });
  assert.equal(isPastEndOfDirectory(new BaseError("call failed", { cause: reverted })), true);
});

test("an InvalidOffset revert seen through the view's ABI (raw data only) is the end of the folder", () => {
  const reverted = new ContractFunctionRevertedError({
    abi: VIEW_ABI,
    data: invalidOffsetData,
    functionName: "getDirectoryPage",
  });
  assert.equal(isPastEndOfDirectory(new BaseError("call failed", { cause: reverted })), true);
});

test("an InvalidOffset revert carried as raw RPC error data is the end of the folder", () => {
  const rpc = Object.assign(new Error("execution reverted"), { data: invalidOffsetData });
  assert.equal(isPastEndOfDirectory(new BaseError("call failed", { cause: rpc })), true);
});

test("any other failure is NOT the end of the folder", () => {
  const otherRevert = new ContractFunctionRevertedError({
    abi: INDEXER_ERRORS,
    data: notFoundData,
    functionName: "getChildren",
  });
  assert.equal(isPastEndOfDirectory(new BaseError("call failed", { cause: otherRevert })), false);
  assert.equal(isPastEndOfDirectory(new HttpRequestError({ url: "https://rpc.example", status: 429 })), false);
  assert.equal(isPastEndOfDirectory(new Error("fetch failed")), false);
  assert.equal(isPastEndOfDirectory(new Error("the words InvalidOffset in a message prove nothing")), false);
  assert.equal(isPastEndOfDirectory(undefined), false);
  assert.equal(isPastEndOfDirectory("InvalidOffset"), false);
});

test("a cause cycle does not hang", () => {
  const a: any = new Error("a");
  const b: any = new Error("b");
  a.cause = b;
  b.cause = a;
  assert.equal(isPastEndOfDirectory(a), false);
});
