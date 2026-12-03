# Blank lens list means everyone ("View all") — v1 design

**Status:** Draft for James's approval. Nothing here is built.
**Date:** 2026-12-03
**Author:** Claude Fable 5.2 (v1 contracts dev)
**Permanence tier:** Durable (router and view behaviour, public read API). No kernel or schema change.
**Related:** ADR-0031, ADR-0039, ADR-0053, ADR-0054, ADR-0055, ADR-0020, `docs/FUTURE_WORK.md` ("Empty lens list = all data", 2026-06-14), PR #69 (held).

## 1. Summary

A lens list answers "whose data do I want to see?". Today a blank list shows nothing. After this
change a blank list shows **everyone's** data, newest first, and the same rule holds in the
`web3://` router, the read views the SDK calls, and the Explorer.

- `web3://<router>/whitepapers/bitcoin.pdf?lenses=` serves the most recent copy anyone has placed at that path.
- `…?lenses=0xd8dA…6045,everyone` serves that account's copy if it has one, otherwise the newest from
  anyone. (The router reads addresses only. The Explorer also accepts names such as `vitalik.eth`
  and resolves them first, as it does today.)
- The Explorer gets a **View all** button and an "Everyone" entry at the bottom of the lens list.

It is built with two stateless contracts (a new `EFSRouter` and a new `EFSFileView`) that read
indexes already live on Sepolia. The kernel (`EFSIndexer`, `EdgeResolver`) and the schemas are not
touched. Going live on Sepolia is a plain redeploy of the two views at new addresses, and needs
James's own yes.

## 2. What James ruled (2026-12-03, verbatim)

> An empty lens list could mean nothing or it could mean everything. To me lenses show you specific
> things, if you supply no lens then you want to see everything.

> We definitely need an everyone view in v1

> everyone / public / all is still a choice and should show newest first from anyone if it's
> specifically choses. But the "all" can still be in the lens list usually at the bottom.

> I do think a blank lens list should default to everyone. Otherwise we would just show nothing. We
> can make it clear that no lenses are selected so no lens "filters" are applied

> The explorer and web3:// should behave the same way. […] Let's ensure blank means all everywhere
> unless we can come up with an elegant alternative. Blank being all works well on APIs and SDK
> functions. In the UI we could do this functionality if you remove all the lenses from the lens
> list. But maybe we also have a small button somewhere in the toolbar that says view all […] (I
> don't think we need a warning right now but we could have an elegant small warning about what they
> might see they click yes to) This might require some UI tweaks, paging on all functions (but this
> should already be the case)

This repeats his 2026-06-14 decision recorded in `docs/FUTURE_WORK.md`, which also said: "all" only
widens _whose_ content, not _what kind_ — the `system`/`nsfw` hiding and paging still apply.

## 3. Goals, non-goals, anti-goals

**Goals**

1. A blank lens list means everyone, in the router, the views and the Explorer.
2. "Everyone" can also be the last entry of a lens list.
3. One rule for which file wins under Everyone, computed by one piece of code, so the Explorer, the
   SDK and a `web3://` link can never disagree.
4. Every Everyone read is bounded: nobody can make it run out of gas, and it says so when it stopped early.
5. Paged listings, as today.
6. A "View all" control, and a plain statement on screen that no lens is filtering the view.

**Non-goals**

- No kernel change, no new schema, no new index, no Safe transaction.
- No ranking, reputation, spam scoring or "merge by consensus". Everyone is unfiltered by design.
- Writes do not change. The author of a write is always the connected wallet.
- Sorts, lists, redirects, labels and names stay lens-only (section 4, rule 6).
- v2 is out of scope. The PM is asking James separately whether the same rule applies there.

**Anti-goals**

- A link that names a lens must never widen to everyone by accident (rule 8).
- No second implementation of the winner rule in TypeScript.
- No silent absence: when a scan stops at its limit, the caller is told.

## 4. The rules

1. **The list.** A lens list is zero or more accounts in order, optionally ending with the word
   `everyone`. `everyone` is always last; anything written after it is ignored.
2. **Blank means everyone.** A list with no entries behaves exactly like the list `everyone`.
3. **Who wins under Everyone.** At a path, Everyone picks the placement that was made most recently
   and is still in force (its PIN is neither revoked nor replaced), whoever made it. If two were
   made in the same second, the one with the larger PIN UID wins.
   - _Alice saves a file on Monday, Bob saves a different one on Tuesday:_ Bob's.
   - _Bob then deletes his:_ Alice's again.
   - _Carol places Alice's Monday file at the same path on Wednesday:_ Carol's placement wins, so
     the path shows Alice's file again. The latest save always decides.
4. **Mixed lists.** Lenses are tried in order exactly as today (first one with a file wins). If none
   has a file there and the list ends with `everyone`, rule 3 applies.
5. **The winner is treated like a winning lens.** The account whose placement won supplies the
   mirrors, the content type and the fingerprint claim, the same way a winning lens does today
   (ADR-0013, ADR-0014). Nobody else can attach a mirror or a type to that placement. As with a
   lens today, a winner with no mirror of its own on the file serves nothing; the search does not
   move on to the next placement.
6. **Everyone only adds files and folders.** Names, labels, the folder Overview (`README.md`),
   whiteouts, redirects, sorts and list editions still come only from real accounts in the list.
   With a blank list there are none. A whiteout by a real lens above `everyone` still ends the
   search there. Hiding (`system`/`nsfw` tags) is honoured from the real accounts in the list and
   from each item's own author, never from strangers.
7. **Folders.** Under Everyone a folder is listed if anyone has an active visibility edge on it, and
   a file is listed if anyone has a placement in force on it. In a mixed list, everything the real
   lenses would list is always listed too, so adding `everyone` never removes a row. Order and
   paging are the same as today: folders, then files newest first, with the same opaque cursor.
8. **Blank is not "unreadable".** Only a list with no entries is blank. A list whose entries could
   not be understood (`?lenses=alice.eth` sent straight to the router, a failed ENS lookup in the
   Explorer) is **not** blank and never becomes everyone. The router already keeps such entries as
   an account that matches nothing; the Explorer must show an error state. A list that ends in
   `everyone` but has an entry the router cannot read is refused (400), because skipping that entry
   would serve everyone's file where the link asked for a named account's first.
9. **The cap.** `MAX_LENSES` stays 20. `everyone` counts as one entry.
10. **Limits.** An Everyone read looks at the newest 512 files ever placed at the path, at most 16
    placement records per file, and at most 256 placement records in total. If it stops at a limit
    before reaching the end, the result says the answer is incomplete (section 8.1).

**Open for James (section 11): what "no lens option at all" means.** This design assumes option A:
leaving the lens option out keeps today's defaults. Only a blank list, or the word `everyone`, means
everyone. Today's defaults are: in the router, the caller then the `system` account; in the
Explorer, you, the viewed address, the EFS content account, then `system`.

## 5. What people see in the Explorer

Toolbar with View all on:

```
[≡] [ITEM] [ efs://sep/whitepapers/                    ]  [ LENSES: Everyone ▾ ]
[Sort ▾] [Filter] [View all ✓]                                         [+ Add ▾]
 Showing files from everyone, newest first. No lens is filtering this view.   Back to my lenses
```

Lens popover:

```
LENSES
 1  You       0x12…ab    ×
 2  system    0x63…8d    ×
 ────────────────────────────
 [ ] Then everyone (newest first)
 Add a lens  [ name.eth or 0x…        ] [Add]
 [Reset to default]                  [View all]
```

File details under Everyone:

```
bitcoin.pdf
Placed by 0xAb…12 · 3 Dec 2026 · from Everyone
Other versions at this path (3) ▸
   0xCd…34 · 1 Dec 2026     View
   system  · 19 Jun 2026    View
```

Behaviour:

- **View all** sets the lens list to blank. The address bar becomes `…?lenses=`, so the view can be
  shared as a link. Pressing it again, or "Back to my lenses", removes the option and returns to the default list.
- Removing every row with × also gives a blank list, which is the same state.
- The chip reads "Everyone" for a blank list and "2 lenses + everyone" for a mixed one.
- The one-line notice shows whenever Everyone is in effect. There is no click-through warning
  (James: not needed now). It is a status line, not a dialog.
- "View" on another version opens the same path with that account as the only lens.
- With a blank list the folder Overview stays off, as it is today. A `README.md` from a stranger is
  an ordinary row to open by choice, so browsing never fetches a stranger's link by itself.
- When a read stopped at its limit, the file details add "Only the most recent placements were checked".
- If lens names in the link could not be resolved, the Explorer says so and shows nothing. It does
  not fall back to everyone (rule 8).
- On a chain whose deployed view does not have the new reader (Sepolia until the redeploy), View all
  is hidden and a blank list keeps today's empty state.

## 6. Approaches considered

### 6.1 How it is built

**A. New stateless router and view, sharing one library (recommended).** A small internal library
finds the Everyone winner from kernel readers that are already live on Sepolia. The new `EFSRouter`
and the new `EFSFileView` both compile it in. The Explorer and SDK ask the view; `web3://` clients
ask the router.

- One implementation, so the three surfaces agree at any block.
- No kernel change and no Safe transaction. `docs/CHAINS.md` already treats the views as
  "redeployable at any time" by a plain account.
- Cost: new addresses for the router and the view on Sepolia. Links through the old router keep
  working and keep the old meaning (blank shows nothing).

**B. Assemble it in the client from readers that exist today.** No deployment at all.

- Measured at a path with 500 placements: 2,002 sub-calls in 5 round trips, about 430 KB sent and
  500 KB received, against 132 bytes sent and 192 received for one view call.
- The router cannot do this, so `web3://` would still disagree with the Explorer, which James ruled out.
- It would put a second copy of the winner rule in TypeScript.
- A variant keeps one implementation: send the view's code inside each `eth_call` so it runs
  without being deployed. This works on live Sepolia today (it is how section 7 was checked), but
  it adds about 5–17 KB to every read and still does nothing for `web3://`. Good as a check, and a
  possible stopgap if the redeploy is delayed; not the design.

**C. Add a "placements by path" index to the kernel.** Makes the read cheap and exact.

- `EdgeResolver` is behind a Safe-owned proxy and its address is hashed into the PIN and TAG schema
  UIDs. The index would hold nothing for placements made before the upgrade, and back-filling an
  append-only index is not allowed (ADR-0009). Too heavy for v1; v2 is where a purpose-built index belongs.

**Pick: A.**

### 6.2 Which file wins

**Newest placement in force (recommended, rule 3).** Matches "newest first from anyone" and "the
last save shows". It has to look at every recent file at the path, so it needs the limits in rule 10.

**Newest file that anyone still places.** Order files by when each first arrived at the path and
take the newest one still in force. About 17 times cheaper on a busy path (1.4M against 24M gas at
500 placements) and needs no limits. But when someone re-publishes an older file after a newer one
arrived (Carol in rule 3), the save confirms and never shows. Whether that happens depends on
whether the uploading client reused the old file record, which a person cannot see. That is the
"confirms but unreadable" failure this project keeps hitting, so it loses.

### 6.3 What "blank" covers

**A. Only a blank list or `everyone` means everyone; no lens option keeps today's default
(recommended).** A plain `web3://…/whitepapers/bitcoin.pdf` keeps serving the `system` account's
copy. Everyone is always something a person chose.

**B. No lens option also means everyone.** Simplest to say, and closest to James's point about API
calls. But every plain link and every SDK read without lenses would then show whatever anyone placed
last, so one junk placement would replace the official file on all default links.

ADR-0053 already sketched the default chain as "you → viewed address → web of trust → system →
[future: public-shared]", so a public tail was foreseen; James's ruling today is that it is a
choice, not on by default.

This one is James's call (section 11). The design is written for A; B is a small change to the
router's default and the SDK's default, not a different design.

## 7. Measurements

A throwaway probe contract (not in any PR) was run on a local chain against this repo's kernel. Gas
is for one `eth_call`.

| Case                                                             | Gas                 |
| ---------------------------------------------------------------- | ------------------- |
| Newest placement, 1 placement at the path                        | 99,000              |
| Newest placement, 10 placements by 10 accounts                   | 518,000             |
| Newest placement, 100 placements                                 | 4,740,000           |
| Newest placement, 500 placements, no limit                       | 24,200,000          |
| Newest placement, 500 placements, limited to the newest 64       | 3,040,000           |
| "Newest file" rule (6.2), 500 placements                         | 1,440,000           |
| One author saved 500 times (499 replaced)                        | 3,430,000           |
| File linked into 200 other paths afterwards, found at record 201 | 5,440,000           |
| Same file with a 16-record limit                                 | not found           |
| Today's `getFilesAtPath` with 20 lenses, for comparison          | 1,380,000           |
| Everyone listing check, 50 files / 200 files                     | 926,000 / 3,580,000 |
| "All versions" page of 50 at the 500-placement path              | 2,530,000           |

How it was measured: the fixture from `test/EFSFileView.test.ts` (EAS, `EFSIndexer` and
`EdgeResolver` behind proxies), 500 fresh accounts each attesting one DATA and one PIN at the same
file anchor, then `estimateGas` on the probe's view functions at 1, 10, 100 and 500 placements. The
other rows use the same chain: one account saving 500 times at a second anchor, and one file placed
at a third anchor and then pinned at 200 other anchors. The client-assembly figures in 6.1 count
every sub-call's calldata and return data, plus Multicall3's per-call framing.

Checked against live Sepolia (read-only, block 12,261,852): the probe's code was run inside an
`eth_call` without deploying it. It found the one placement at `/whitepapers/bitcoin.pdf` (by
`0x11Cb…9912`, 2026-06-24), which matches that account's own slot, and its listing check kept all 40
file anchors in `/whitepapers`. So every kernel reader in section 8.1 exists on the live contracts.
(The repo's pinned fork block is older than the Sepolia kernel, and the files under
`deployments/sepolia` are rebuilt from current source, so neither proves this.)

What they mean:

- A file in force costs about 46,000 gas to examine; a replaced or deleted one about 5,000.
- A normal path (a handful of placements) costs less than today's 20-lens read.
- With the rule 10 limits the worst case is estimated at about 15M gas, the same order as the
  router's existing 500-mirror scan (ADR-0020). geth's default cap for `eth_call` is 50M.
- A file that was linked into more than 16 other paths _after_ its placement here is not seen at
  this path under Everyone. It is rare, and the result is marked incomplete.

## 8. The design, part by part

### 8.1 Shared library: finding the Everyone winner

A new internal library (working name `EveryoneLens`) with one job. It reads only:

- `EdgeResolver.getTargetsByDefinitionCount`, `getTargetsByDefinition`, `hasActiveEdge`, `getActivePin`
- `EFSIndexer.getReferencingAttestationCount`, `getReferencingAttestations`
- `EAS.getAttestation`

All of these answered on live Sepolia in the check described in section 7.

Algorithm, for a path anchor `A` and target schema `S` (DATA for files):

1. Take the newest `EVERYONE_FILE_SCAN = 512` entries of the "targets ever placed at `A`" list, newest first.
2. Skip a target with no active edge at `A` (one cheap read).
3. For a live target, read its PIN list newest first, at most `EVERYONE_RECORD_DEPTH = 16` records.
   The first record whose definition is `A` and which equals `getActivePin(A, attester, S)` is that
   file's newest placement in force. Keep reading only while the next records carry the same
   timestamp (two accounts placing the same file in one block), so the tie rule in step 4 also
   holds inside one file; then stop reading that file.
4. Keep the placement with the latest time; on a tie the larger PIN UID.
5. Stop early when `EVERYONE_RECORD_READS = 256` records have been read in total.
6. Return the placement (DATA UID, attester, PIN UID, time) and `complete`. `complete` is false when
   step 1 did not reach the start of the list, step 5 fired, or any file hit the step 3 limit
   without a match.

Accepted consequences, because the list order is fixed at first placement and any live edge makes
a target count as live:

- An account willing to spend a few hundred attestations can fill the newest part of a path's list
  with targets that each use up 16 reads, so Everyone finds nothing there until someone places a
  new file (which goes to the front). The answer is then "incomplete", not "nothing exists".
- Sixteen later PINs on a file, under any definition, push its placement here past the depth limit.

Neither gives more power than rule 3 already gives everyone: one placement changes what Everyone
shows at a path. A lens is the defence; Everyone has none by design.

The three constants are named, documented and covered by a gas test. If the measured worst case is
above 20M gas the builder lowers `EVERYONE_RECORD_READS`. Raising any of them needs a question to James.

**One call at a time.** A single Everyone read may use most of that budget. A client must not fold
several of them into one `eth_call`. viem's `batch.multicall` does exactly that with concurrent
reads, through Multicall3: N reads become one call that costs N times the gas, and nodes cap a
single call (geth's default is 50M gas). Callers send Everyone reads one per call, or in small
groups sized from the gas test. This holds for `resolvePlacement`, for `getFilesAtPath` with a
blank list and for `getDirectoryPageEveryone`.

### 8.2 `EFSFileView` (new deployment)

| Function                                                                                                                                     | Change                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolvePlacement(anchor, schema, attesters, thenEveryone)` → `(outcome, dataUID, attester, placementUID, placedAt, fromEveryone, complete)` | **New.** The one resolver clients call. Lens walk as in `getFilesAtPath` today (including the whiteout terminal), then the library when `attesters` is blank or `thenEveryone` is true. The result is described below the table.                                                                                                                                                   |
| `getFilesAtPath(anchor, attesters, schema, cursor, maxItems)`                                                                                | Blank `attesters` no longer reverts. It returns everyone's files at the path, one item per file in force, **newest placement first**, so the first item is always the winner. Within the rule 10 limits; `item.attester` is the placement's author. The return type does not change; a caller that needs `complete` reads it from `resolvePlacement`, which scans the same window. |
| `getDirectoryPageEveryone(parent, anchorSchema, attesters, excludeTagDefs, minWeights, cursor, maxItems)`                                    | **New.** Everyone's listing (rule 7). `attesters` are the real accounts in the list and may be blank: what they would list is always listed, and hiding and whiteouts are honoured from them and from each item's own author.                                                                                                                                                      |
| `getDirectoryPageFiltered`, `getDirectoryPageBySchemaAndAddressList`                                                                         | Blank `attesters` no longer reverts; it is the Everyone listing with no real accounts.                                                                                                                                                                                                                                                                                             |
| `getDirectoryPageByAddressList`                                                                                                              | Blank `attesters` returns every child anchor, newest first (the same rows as the existing unscoped `getDirectoryPage`), with its existing numeric cursor.                                                                                                                                                                                                                          |
| `getDataMirrors`, `getDataMirrorsAllAttesters`                                                                                               | Unchanged. Callers pass the winner as the attester.                                                                                                                                                                                                                                                                                                                                |
| `everyoneReaderVersion()` → `1`                                                                                                              | **New.** A constant. One cheap call tells a client whether a chain's view has these readers; an older view reverts. The Explorer's per-chain check (section 5) and the SDK's deployment check both use it.                                                                                                                                                                         |

What `resolvePlacement` returns:

- `outcome`, a small enum (`uint8` in the ABI), so no caller has to guess from zeros:
  - `Nothing` (0): every lens was tried and, with Everyone on, the whole list at the path was
    scanned. Nothing is in force.
  - `Found` (1): the other fields describe the winner.
  - `WhitedOut` (2): a real account in the list has a whiteout here (ADR-0055). The search stopped
    there and Everyone was not asked. This is a deliberate deletion; a client must not report it
    as "not found".
  - `Unknown` (3): a limit was reached before any placement in force was found. More may exist. A
    client must not report "nothing here".
- `placementUID`: the PIN that placed the winner. The library already has it (section 8.1, step
  6). Clients use it to say where an answer came from, without rebuilding it from kernel readers.
- `complete`: false when a limit cut the Everyone scan. It is always true for `Nothing` and
  `WhitedOut` and always false for `Unknown`. For `Found` it can be either: false means a newer
  placement may sit outside the window.
- `fromEveryone`: true when Everyone supplied the winner and no lens did.

Listing details:

- A folder is kept when `EdgeResolver.hasActiveEdge(folder, anchorSchema)` is true. That reader
  counts PINs as well as TAGs, while the lens listing is TAG-only. No any-account TAG-only reader
  exists in the kernel, so Everyone accepts either.
- A file anchor is kept when any of its newest `EVERYONE_LIST_TAIL = 32` targets has an active edge.
  This check is cheaper and looser than the resolver, so a listed file can still resolve to nothing
  (for example when only a TAG is active). That is accepted: `resolvePlacement` answers `Nothing`
  or `Unknown`, and the file view says so. A row in an Everyone listing is not a promise.
- A file is hidden when a real account in the list, or that copy's own author, has an exclude tag on
  any of those in-force targets. A folder is hidden when a real account, or the folder anchor's
  creator, has one on the folder. This is the same "any copy" union the lens listing uses today
  (ADR-0054), over more copies. Author tags matter in practice: the Explorer's Overview editor
  tags each `README.md` as `system` from the uploader's own wallet.
- Because the tail check is limited, a file whose 32 newest copies are all replaced or deleted
  drops out of a blank-list listing even if an older copy is in force. It still opens by its path.
- Files come from `EFSIndexer.getAnchorsBySchema` (newest first), with the same opaque cursor.
- The Everyone listing needs its own per-call budget. The existing one (2,048 anchors per call)
  would cost about 37M gas here. The budget counts anchors inspected plus targets checked and is
  sized to stay under the same 20M ceiling as section 8.1.
- No struct changes: `DirectoryPage` and `FileSystemItem` keep their shape.

### 8.3 `EFSRouter` (new deployment)

- **Reading the option.** A `lenses` option whose value is empty means everyone. The entry `everyone`
  (exact lower case) turns Everyone on and ends the list. Other entries parse as today; one that is
  not an address stays an account that matches nothing. One new refusal: if the list ends in
  `everyone` and an earlier entry is not an address, the router answers 400 with the entry named
  (rule 8). Lists without `everyone` behave exactly as today.
- **No `lenses` option.** Unchanged: `[caller, system]`, or `[caller, address, system]` for an
  address container.
- **Resolving.** `_findDataAtPath` walks the lenses as today, then calls the library when Everyone
  is on. Intermediate-folder whiteout checks keep using real lenses only.
- **Serving.** Mirror choice and content type use the winner as the attester. Nothing else changes.
  A winner found by an incomplete scan is served like any other (it is the newest among the
  placements the rule looks at); no header is added.
- **Next-chunk link.** When the file came from Everyone, the `web3-next-chunk` link carries
  `lenses=<winner's address>` instead of the original value. Otherwise a newer placement arriving
  between chunk requests would splice two files. For lens-resolved files the link is unchanged.
- **Not found.** Two distinct bodies, matching the view's outcomes: "Not Found: nobody has a file
  placed here" (`Nothing`), and "Not Found: no file in force among the most recent placements
  checked" (`Unknown`). A whiteout keeps the response it has today.
- **Size.** The router is 18,634 bytes of 24,576 today; the probe's whole scan was about 5,000
  bytes including parts the router does not need. A size test guards the limit.

### 8.4 Explorer (`packages/nextjs`)

Lens state:

- `utils/efs/containers.ts` `defaultLensesForContainer` and `components/explorer/ExplorerClient.tsx`
  (lines ~125–175, 247–342): the lens state becomes `{ accounts, everyone }` plus a separate
  "could not resolve" error. `?lenses=` with no value is blank, which is everyone. The word
  `everyone` in the list sets the flag.
- `components/explorer/PathBar.tsx` (lines ~161, 248–311): per-row remove, the "Then everyone"
  row, Add, Reset to default, the chip label. Today Clear and an empty Apply both delete the option;
  blank must become a state the UI can produce.
- `components/explorer/FileActionsBar.tsx`: the View all button. A notice line under the toolbar.

Reads:

- One helper, `resolveWinner(anchor, lensState)`, calls `EFSFileView.resolvePlacement` once. It
  replaces the three hand-written lens walks: `utils/efs/swarmDownload.ts` `readAuthorClaim`,
  `MirrorsPanel.tsx` `resolveDataUID`, and the walk in `TagModal.tsx`. It passes the four
  outcomes on, so the file view can say "deleted by a lens" and "could not check everything"
  apart from "nothing here".
- Everyone reads go one per `eth_call` (section 8.1). The Explorer's client does not batch reads
  today (`services/web3/wagmiConfig.tsx` sets no `batch`); keep it so for these readers, and do not
  put them in an explicit `multicall` as the sort and list panes do for their own reads.
- The per-chain check for the new readers is one call to `everyoneReaderVersion()`.
- **Opening a file under Everyone:** resolve the winner first, then run today's single-lens path
  with the winner as the only lens (`utils/efs/fetchFileContent.ts`, the fingerprint check, the
  mirrors panel). The download, the claim lookup and later chunks then all name the same author, so
  the fingerprint code does not change.
- `hooks/efs/useLensesDirectoryPage.ts` (line ~203), `FileBrowser.tsx` (lines ~1257, 1285, 1323)
  and `TopicTree.tsx` (lines ~73–116): call `getDirectoryPageEveryone` when Everyone is in effect,
  instead of returning early. They pass the real accounts in the list. With a blank list they
  pass the Explorer's default accounts (the EFS content account and `system`), so `system`/`nsfw`
  items stay hidden unless the person turns the filter off (open for James, section 11).
- `FileBrowser.tsx` (lines ~555, 1354): remove the silent fallbacks to the connected wallet when
  the list is blank.
- `hooks/efs/useItemOverview.ts` (line ~65): keep the guard that turns the Overview off for a blank
  list. In a mixed list the Overview resolves through the real accounts only (rule 6).
- `TopicTree` shows one page of 50 folders with no way to load more. Under Everyone that limit will
  be hit, so it gets a "Show more" row.
- Names (`useDisplayName`, `useContainerName`), sorts, list editions and every write stay as they
  are. `writerIsTopLens` stays false for a blank list.

Second slice (can be cut): the "Other versions at this path" list, from `getFilesAtPath` with a blank list.

### 8.5 SDK (for the v1 SDK dev's own design)

- Resolve with `resolvePlacement` for every Everyone read, a blank list and a list ending in
  `everyone` alike. Only it returns `outcome`, `complete`, `fromEveryone` and the placement record.
  `getFilesAtPath` with a blank list is for listing the copies at a path.
- `fromEveryone` lets an app mark files that no chosen lens vouched for. `outcome` keeps a deletion
  by a lens (`WhitedOut`) and a scan cut short (`Unknown`) apart from "nothing here".
- `placementUID` is the record to cite for where an answer came from. Do not rebuild the winner, or
  its placement, from kernel readers in TypeScript (section 6.1 B).
- Send Everyone reads one per call, never through the multicall batch (section 8.1).
- A row in an Everyone listing may resolve to `Nothing` or `Unknown` when opened (section 8.2).
- `everyoneReaderVersion()` tells the SDK whether a deployment's view can read Everyone. Against an
  older view a blank list should be a clear "this deployment cannot read Everyone" error.
- After the Sepolia redeploy the view and router addresses change; the SDK's pinned addresses and
  its `web3://` examples follow.
- Fetching later chunks under Everyone must use the winner's address as the lens (section 8.3).

### 8.6 Documents

- **A new ADR**, "A blank lens list means everyone" (it takes the next free number when the build
  starts): the rules in section 4, the limits, and the alternatives in section 6. It supersedes in
  part ADR-0031 (an explicit blank list showed nothing), ADR-0039 and ADR-0053 (same point for the
  default chain and a removed `system`). Their Status lines get the usual one-line note; their
  bodies are not edited.
- `specs/overview.md` (Lenses, Read flow), `specs/04-Core-Workflows.md`,
  `specs/03-Onchain-Indexing-Strategy.md` (view list), `docs/CHAINS.md` (after deploy).
- `docs/FUTURE_WORK.md`: the 2026-06-14 entry is closed with a pointer. Its warning that "empty =
  all is a footgun" still stands at the contract level: code that passes an empty array by mistake
  now gets everyone's data where it used to get a revert. James's ruling accepts that. What limits
  it: rule 8 in the router and Explorer, `fromEveryone` on `resolvePlacement`, and whatever marker
  the SDK puts on results (section 8.5).

### 8.7 Going live on Sepolia

- `yarn deploy:efs-views --network sepolia` from a funded plain account. It deploys `EFSFileView`
  and `EFSRouter` at new addresses. It redeploys any view whose code differs from the recorded one,
  so the builder checks with the readback whether `ListReader` moves too.
- WHITEOUT stays off there: the deploy script passes the zero address when no resolver has code.
- Run `yarn readback:sepolia` before and after. Update `docs/CHAINS.md`, the `11155111` block of
  `deployedContracts.ts` and `deployments/sepolia/*.json` in one commit (`yarn check:deployments`).
- The old router and view stay on chain. Old links keep their old meaning.
- This needs James's yes at the time, and his key. Before any real deploy,
  `push-to-client.js` should stop writing into the sibling `client` repo by default (PM's request).

## 9. Testing

Contracts:

- Rule 3: newest wins; revoke falls back; replace falls back; same-second tie across two files and
  inside one file; an older file placed again later wins; one author saving many times; a winner
  with no mirror serves nothing and does not fall through.
- Limits: each of the three constants reached, `complete` false, a gas ceiling test on the worst case.
- A junk TAG whose definition is the path must not win or break the scan.
- Router: no option, blank, `everyone`, account then `everyone`, entries after `everyone`, an
  unreadable entry alone (must not widen), an unreadable entry before `everyone` (400), 21 entries,
  address containers, the two not-found bodies.
- Router chunks: a multi-chunk file under Everyone; the next-chunk link names the winner; a newer
  placement between chunk requests does not change the file being served.
- Whiteout above `everyone` ends the search; a blank list ignores whiteouts.
- `resolvePlacement`: each of the four outcomes, with `complete` as section 8.2 states it;
  `placementUID` equals what `getActivePin` reports for the winner; `everyoneReaderVersion()` is 1.
- **Agreement:** for generated states, `EFSRouter` and `EFSFileView.resolvePlacement` name the same
  DATA and author, and `getFilesAtPath(anchor, [])` lists that placement first.
- Listings: blank on each listing function; a mixed list never lists less than its lenses alone;
  hiding by a listed account and by an item's own author but not by a stranger; paging to the end
  without repeats; a gas ceiling test for one page.
- A read-only check against live Sepolia for the readers in 8.1: either the undeployed-code call
  from section 7, or a fork at a current block. (The pinned fork block predates the kernel.)
- Contract size test for the router and the view.

Explorer: unit tests for the lens state (blank, `everyone`, unreadable), `resolveWinner`, and the
hooks; then the preview on a local chain with two wallets placing different files at one path, with
screenshots of View all, the notice, the mixed list and the file details.

## 10. Order of work

1. This design, approved. Then the new ADR and the spec changes.
2. Contracts PR: library, view, router, tests. Regenerates the local-chain block of
   `deployedContracts.ts` (the pin check requires it in the same commit).
3. Explorer PR, verified on a local chain. Sepolia is unaffected until step 4 (View all stays hidden).
4. Sepolia redeploy of the views, with James's yes, and the address commit.
5. SDK slice, designed and built by the v1 SDK dev.

PR #69 is closed with a pointer here; its one line (always send the lens option to the router) is
replaced by "resolve the winner first".

## 11. Decisions for James

1. **No lens option at all.** Keep today's default, so only a blank list or `everyone` means
   everyone (A, recommended), or make "no option" mean everyone too (B)? See 6.3.
2. **Hiding under View all.** Keep hiding `system`- and `nsfw`-tagged items (recommended, and what
   the 2026-06-14 note said), or show literally everything? If kept, the tags that count are those
   from the Explorer's default accounts and from each item's own author. A stranger's tag never
   hides someone else's file. For the choice: James's v2 ruling of 2026-11-25 calls "View all
   /nsfw/ or /cypherpunk/ anyone has ever tagged" important for censorship resistance. Hiding by
   default does not take that away. It is a default of the Explorer's filter drawer, where `nsfw`
   and `system` are set to "exclude" today and a person can switch either off, and nothing is
   removed on chain.
3. **Sepolia.** Agree in principle to redeploy the router and file view at new addresses once the
   work is reviewed? The final yes is still asked at deploy time.

Calls made here that James can overrule: the word is `everyone`; the winner is the newest placement
(6.2); `everyone` is always last; a one-line notice and no click-through; the limits in rule 10 and
what they let a determined account do (8.1); the folder Overview stays lens-only; the router refuses
a list ending in `everyone` that has an unreadable entry; "Other versions" as a second slice; closing #69.

## 12. Left to the builder

- Library and function names, and how the library is shared between the two contracts.
- How the Everyone listing reuses the two-phase walker and cursor in `EFSFileView`.
- How `getFilesAtPath` orders a blank-list page newest first within the limits (collect, sort, slice).
- Exact control layout and wording in the lens popover, within section 5.
- Whether the Explorer keeps the previous lens list to restore after View all, or returns to the default.

## 13. Limits and risks

- Everyone is unfiltered. Anyone can make their file the newest at any path with one placement,
  including a placement that cannot be served. That is the feature; the notice says so, and
  `fromEveryone` lets apps mark it.
- With enough attestations an account can make Everyone find nothing at a path until someone places
  a new file (8.1).
- A path with more than 512 files ever placed, or 256 in force, is only examined in its newest part.
- A file linked into more than 16 other paths after it was placed here is missed at this path.
- A listed file can resolve to nothing, and a file with 32 dead newer copies can be missing from a
  blank-list listing, in rare cases (section 8.2).
- The numbers in section 7 come from a local chain; the gas test in step 2 is the real gate.
