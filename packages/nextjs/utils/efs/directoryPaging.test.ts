import assert from "node:assert/strict";
import { test } from "node:test";

const { DIRECTORY_PAGE, FolderWalkError, MAX_FOLDER_CHILDREN, readFolderChildren } = await import(
  "./directoryPaging.ts"
);

/** A folder of `n` children whose reads are recorded; `fail` throws on the page starting there. */
function folder(n: number, opts: { fail?: bigint; short?: bigint; grow?: boolean } = {}) {
  let count = BigInt(n);
  const pages: bigint[] = [];
  let countReads = 0;
  return {
    pages,
    readCount: async () => {
      countReads += 1;
      if (opts.grow && countReads > 1) count += 1n;
      return count;
    },
    readPage: async (start: bigint, length: bigint) => {
      pages.push(start);
      if (start >= count) throw new Error("InvalidOffset()"); // what the indexer would do
      if (opts.fail === start) throw new Error("fetch failed");
      const end = start + length < count ? start + length : count;
      const items = Array.from({ length: Number(end - start) }, (_, i) => Number(start) + i);
      return opts.short === start ? items.slice(1) : items;
    },
  };
}

test("reads every child and never asks for a page past the end", async () => {
  for (const n of [0, 1, 499, 500, 501, 1000, 1500]) {
    const f = folder(n);
    const children = await readFolderChildren(f.readCount, f.readPage);
    assert.equal(children.length, n, `n=${n}`);
    assert.deepEqual(children, Array.from({ length: n }, (_, i) => i), `n=${n}`);
    // A multiple of the page size used to end on an InvalidOffset revert; now no page starts at n.
    assert.ok(f.pages.every(start => start < BigInt(n)), `n=${n}: ${f.pages}`);
    assert.equal(f.pages.length, Math.ceil(n / Number(DIRECTORY_PAGE)), `n=${n}`);
  }
});

test("a failed page read propagates, so the caller removes nothing", async () => {
  const f = folder(1200, { fail: 500n });
  await assert.rejects(readFolderChildren(f.readCount, f.readPage), /fetch failed/);
});

test("a failed count read propagates", async () => {
  await assert.rejects(
    readFolderChildren(
      async () => {
        throw new Error("rate limited");
      },
      async () => [],
    ),
    /rate limited/,
  );
});

test("a short page before the end is refused, not taken as the end of the folder", async () => {
  const f = folder(1200, { short: 0n });
  await assert.rejects(readFolderChildren(f.readCount, f.readPage), FolderWalkError);
});

test("a folder over the cap is refused before any page is read", async () => {
  const f = folder(Number(MAX_FOLDER_CHILDREN) + 1);
  await assert.rejects(readFolderChildren(f.readCount, f.readPage), (e: unknown) => {
    assert.ok(e instanceof FolderWalkError);
    assert.match((e as Error).message, /nothing was removed/);
    return true;
  });
  assert.equal(f.pages.length, 0);
});

test("a folder at the cap is read in full", async () => {
  const f = folder(Number(MAX_FOLDER_CHILDREN));
  const children = await readFolderChildren(f.readCount, f.readPage);
  assert.equal(children.length, Number(MAX_FOLDER_CHILDREN));
});

test("a folder that gains a child during the walk is refused", async () => {
  const f = folder(700, { grow: true });
  await assert.rejects(readFolderChildren(f.readCount, f.readPage), /changed while it was being read/);
});
