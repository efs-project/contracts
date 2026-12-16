/**
 * Reading every child of one folder, for a walk that must not under-collect.
 *
 * A folder delete revokes what a walk of the subtree found and then tells the person the
 * folder is gone. If the walk stops early it removes part of the folder and reports all
 * of it removed. So the walk pages by the indexer's child count and stops exactly there:
 * it never asks for a page past the end, and never treats a failed read as "no more
 * children". (Using `getChildren`'s `InvalidOffset()` revert as the end-of-list signal is
 * not safe: viem's fallback transport can answer a revert with a dead endpoint's error.)
 */

/** Children per page; `EFSFileView.getDirectoryPage` serves up to this many per call. */
export const DIRECTORY_PAGE = 500n;

/** The most children of one folder a walk reads (50 pages). Larger folders are refused. */
export const MAX_FOLDER_CHILDREN = 25_000n;

/** A walk that cannot vouch for a complete list. Its message is meant for the person. */
export class FolderWalkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderWalkError";
  }
}

/**
 * Every child of one folder, in page order. `readCount` gives the indexer's child count
 * (`EFSIndexer.getChildrenCount`); `readPage(start, length)` one page of it. A read error
 * propagates unchanged. Throws a `FolderWalkError`, before reading any page, for a folder
 * over `MAX_FOLDER_CHILDREN`; and after reading, for a page that comes back short before
 * the end or a count that changed during the walk (a child added meanwhile shifts the
 * pages, so one could be missed).
 */
export async function readFolderChildren<T>(
  readCount: () => Promise<bigint>,
  readPage: (start: bigint, length: bigint) => Promise<readonly T[]>,
): Promise<T[]> {
  const count = await readCount();
  if (count > MAX_FOLDER_CHILDREN) {
    throw new FolderWalkError(
      `A folder here has ${count} items, more than the ${MAX_FOLDER_CHILDREN} the Explorer can remove at once, so nothing was removed. Delete what is inside it first.`,
    );
  }
  const children: T[] = [];
  for (let start = 0n; start < count; start += DIRECTORY_PAGE) {
    const want = count - start < DIRECTORY_PAGE ? count - start : DIRECTORY_PAGE;
    const page = await readPage(start, DIRECTORY_PAGE);
    // A folder's children are ANCHORs, which can't be revoked, so every window is full: a short
    // page means the read was wrong, not that the folder ended.
    if (BigInt(page.length) < want) {
      throw new FolderWalkError(
        "Could not read everything inside this folder, so nothing was removed. Try again.",
      );
    }
    children.push(...page.slice(0, Number(want)));
  }
  if ((await readCount()) !== count) {
    throw new FolderWalkError("This folder changed while it was being read, so nothing was removed. Try again.");
  }
  return children;
}
