import { hasEfsDeployment } from "./efsDeployment.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const declarations = {
  31337: { Indexer: { address: "0x1" }, EAS: { address: "0x2" } },
  14853: { EAS: { address: "0x2" } },
};

test("a chain with an Indexer entry has EFS", () => {
  assert.equal(hasEfsDeployment(declarations, 31337), true);
});

test("a chain with no entry, or only EAS, does not", () => {
  assert.equal(hasEfsDeployment(declarations, 5234), false);
  assert.equal(hasEfsDeployment(declarations, 14853), false);
  assert.equal(hasEfsDeployment(null, 31337), false);
});
