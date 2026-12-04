/**
 * Telling "this folder has no more children" apart from "the read failed".
 *
 * `EFSIndexer.getChildren` (and `EFSFileView.getDirectoryPage` on top of it) reverts
 * with `InvalidOffset()` when asked for a page that starts at or past the end of a
 * non-empty folder. A paged walk hits that exactly when the child count is a multiple
 * of the page size, so the revert is a normal end-of-list signal there. Every OTHER
 * failure (RPC down, rate limit, timeout) is not: a walk that treats it as the end
 * under-collects, and a delete built on that walk removes part of a folder and
 * reports the whole thing gone.
 */
import { toFunctionSelector } from "viem";

/** 4-byte selector of `InvalidOffset()`, as it appears in raw revert data. */
export const INVALID_OFFSET_SELECTOR = toFunctionSelector("InvalidOffset()");

/** True only for the indexer's `InvalidOffset()` revert, anywhere in the error's cause chain. */
export function isPastEndOfDirectory(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e: any = error; e && typeof e === "object" && !seen.has(e); e = e.cause) {
    seen.add(e);
    // viem decoded it against an ABI that declares the error.
    if (e.data && typeof e.data === "object" && e.data.errorName === "InvalidOffset") return true;
    // The ABI in use did not declare it (the view re-throws the indexer's error): raw data.
    for (const raw of [e.raw, e.data, e.signature]) {
      if (typeof raw === "string" && raw.toLowerCase().startsWith(INVALID_OFFSET_SELECTOR)) return true;
    }
  }
  return false;
}
