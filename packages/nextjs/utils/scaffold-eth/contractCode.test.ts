import { hasContractCode } from "./contractCode.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom } from "viem";

// A real viem client over a stub EIP-1193 transport: the node answers eth_getCode, and viem shapes
// the result exactly as useDeployedContractInfo sees it.
const clientAnswering = (result: string) =>
  createPublicClient({
    transport: custom({
      async request({ method }: { method: string }) {
        if (method === "eth_getCode") return result;
        throw new Error(`unexpected ${method}`);
      },
    }),
  });

const ADDRESS = "0x806c44f027a6f6ee75aDe3F6DBf1c6DB496FfC67";

test("no code: viem turns the node's 0x into undefined, and that counts as not deployed", async () => {
  const code = await clientAnswering("0x").getBytecode({ address: ADDRESS });
  assert.equal(code, undefined);
  assert.equal(hasContractCode(code), false);
});

test("code: viem passes it through, and that counts as deployed", async () => {
  const code = await clientAnswering("0x6080604052").getBytecode({ address: ADDRESS });
  assert.equal(code, "0x6080604052");
  assert.equal(hasContractCode(code), true);
});

test("both empty shapes are not deployed", () => {
  assert.equal(hasContractCode(undefined), false);
  assert.equal(hasContractCode("0x"), false);
});

test("any non-empty code is deployed", () => {
  assert.equal(hasContractCode("0x00"), true);
  assert.equal(hasContractCode("0x6080604052"), true);
});
