# "View everyone": a blank lens list means everyone — v1 design

**Status:** Draft for James's approval, revised after his feedback of 2026-12-03 and three reviews (v1 SDK dev, v2 PM, a builder's read of the code). Nothing here is built.
**Date:** 2026-12-03
**Author:** Claude Fable 5.2 (v1 contracts dev)
**Permanence tier:** Durable (router and view behaviour, public read API). No kernel or schema change.
**Related:** ADR-0031, ADR-0039, ADR-0053, ADR-0054, ADR-0055, ADR-0034, ADR-0056, ADR-0060, `docs/FUTURE_WORK.md` ("Empty lens list = all data", 2026-06-14), PR #69 (held).

## 1. Summary

A lens list answers "whose data do I want to see?". Today a blank list shows nothing. After this
change a blank list shows **everyone's** data, and the same rule holds in the `web3://` router, the
read views the SDK calls, and the Explorer.

The whole design is one idea: **`everyone` is one more lens, always last in the list. For any
question a lens can answer, its answer is the newest data from anyone.**

- `web3://<router>/whitepapers/bitcoin.pdf?lenses=` serves the newest file anyone has placed at
  that path.
- `…?lenses=0xd8dA…6045,everyone` serves that account's file if it has one, otherwise the newest
  from anyone.
- The Explorer gets a **View everyone** button and an "Everyone" row at the bottom of the lens
  list. Filters keep working. The button only changes whose data is shown.
- Under Everyone a filter hides whatever anyone has put that tag on. This is one of three points
  still open (section 11).
- Nothing is fetched from a server that a file's author chose until the person clicks.

It is built with two stateless contracts (a new `EFSRouter` and a new `EFSFileView`) that read
indexes already live on Sepolia. The kernel (`EFSIndexer`, `EdgeResolver`) and the schemas are not
touched. A typical Everyone read costs about 0.2M gas (section 7).

Not in this design: counting or averaging what many accounts say (votes, "57% nsfw"). That is a
separate "public" mode for later. Section 12 says how this design leaves room for it.

## 2. What James ruled (2026-12-03, verbatim)

On blank meaning everyone:

> An empty lens list could mean nothing or it could mean everything. To me lenses show you specific
> things, if you supply no lens then you want to see everything.

> We definitely need an everyone view in v1

> everyone / public / all is still a choice and should show newest first from anyone if it's
> specifically choses. But the "all" can still be in the lens list usually at the bottom.

> The explorer and web3:// should behave the same way. […] Let's ensure blank means all everywhere
> unless we can come up with an elegant alternative. Blank being all works well on APIs and SDK
> functions. In the UI we could do this functionality if you remove all the lenses from the lens
> list.

On the button and filters:

> View all just goes for lenses. Filters should still apply. Though you're right the wording is a
> bit confusing so maybe we should call it View Everyone or View Public or something. Then later if
> we really want a view all button that does all lenses and disables filters we could still do it.

> Everyone is a good word.

On limits:

> Aren't all functions and APIs paged? So callers can pick their own limit. […] With future EVM and
> gas upgrades 512 might not be a good limit. Why do we even need a limit? If they ask for too much
> and the call fails then it's the callers fault right?

On which file wins: asked "Switch the winner rule to newest file?", he answered "Yes".

On Everyone applying to every read:

> The folder overview should only be a little pane that reads readme.md and displays it. Normal
> rules apply... […] So if a new guy makes a folder called Bitcoin and adds a readme, background,
> files, etc then everyone could view it easily without knowing his address. But all the normal
> stuff just works as if you added his lens to your list.

> I feel like any read should go through the lens system and work the same with a lens or everyone
> as the selected value. All features.

> Though we do have normal reads and "config" reads which gave their own rules where important
> values are only read from the users lens or their system maintainer or the EFS defaults and never
> public.

> I do think everyone should apply everywhere as it's my plan to make an easy browseable mode for
> the whole database since most users don't know about or have addresses to use lenses. Yeah, spam,
> porn, etc will be a problem but that's what filters are for.

On keeping it simple now and the crowd mode later:

> maybe if everyone / public is at the bottom of the lens list we just find the first address with
> data and use that so it acts like a normal lens... but also have a special "public" mode that can
> be enabled that shows crowdsources data and decisions. This could be a huge rabbit hole so lets
> keep this in mind while also coming up with something simple we can ship now that still allows us
> some flexibility later on for more thought out and detailed solutions. Just "first data we find
> wins" might work for now.

On names:

> I am hoping ENS is the primary label we show for addresses but a free self-chosen text label
> would be good to have as long as it's visually different than ENS or has a special icon or
> colored icon outline or something. Users / addresses have their name (ENS -> EFS name -> bare
> address)

On outside servers:

> No outbound HTTP calls anywhere unless the user approves. The other methods allow you to run or
> choose your own node if you want for privacy.

On deploying:

> Sepolia is only important once the dev is done, merged, and we're ready for deploy. This is also
> why I made the devnet so we can easily test these big changes among multiple people without
> local builds.

## 3. Goals, non-goals, anti-goals

**Goals**

1. A blank lens list means everyone, in the router, the views and the Explorer.
2. `everyone` can also be the last entry of a lens list, and behaves like one more lens.
3. One rule for what Everyone answers, computed by one piece of code, so the Explorer, the SDK and
   a `web3://` link cannot disagree.
4. No fixed scan limit in the read API. The caller gives each read a budget and can continue from
   a cursor. A default exists only for callers that cannot choose, such as a link.
5. A "View everyone" control, and a plain statement on screen that no lens is filtering the view.
6. No request to a server chosen by a file's author without the person's click.

**Non-goals**

- No kernel change, no new schema, no new index, no Safe transaction.
- No counting, averaging, reputation or spam scoring. That is the later "public" mode (section 12).
- Writes do not change. The author of a write is always the connected wallet.
- A "View all" that also switches filters off. The name is left free for it.
- v2. It is decided separately (planning `Decisions.md`, 2026-12-03).

**Anti-goals**

- A link that names a lens must never widen to everyone by accident (rule 11).
- No second implementation of the Everyone rule in TypeScript.
- No silent absence: when a read stopped before it could know, the caller is told.

## 4. The rules

1. **The list.** A lens list is zero or more accounts in order, optionally ending with the word
   `everyone`. `everyone` is always last; anything written after it is ignored.
2. **Blank means everyone.** A list with no entries behaves exactly like the list `everyone`.
3. **Everyone is one more lens.** Entries before it are asked first, exactly as today. When it is
   Everyone's turn, its answer is the newest data from anyone.
4. **Which file Everyone shows at a path.** The chain keeps, for each path, a list of every file
   record ever placed there, in the order each one first arrived. Everyone walks that list from
   the newest end and takes the first file that is still in force (some account's placement of it
   is neither revoked nor replaced).
   - _Alice uploads a file on Monday, Bob uploads a different one on Tuesday:_ Bob's shows.
   - _Alice updates hers on Wednesday:_ every upload makes a new file record, so Alice's new one is
     now the newest and shows. A file someone keeps updating always comes back to the top.
   - _Bob deletes his:_ nothing changes; Alice's Wednesday file is still the newest.
   - _The one exception:_ putting the exact old record back does not move it up. If Alice goes
     back to her Monday record while Bob's Tuesday file is still there, Everyone shows Bob's. Her
     own lens shows hers. To come back to the top she saves it again as a new record. Section 6.2
     explains why this is accepted.
5. **Who the placement belongs to.** If the file's own author has it placed at the path, that
   account is the winner. Otherwise it is the account that most recently placed it there.
6. **The winner is treated like a winning lens.** It supplies the mirrors, the content type and
   the fingerprint claim, the same way a winning lens does today (ADR-0013, ADR-0014). Nobody else
   can attach a mirror or a type to that placement. As with a lens today, a winner with no mirror
   of its own serves nothing; the search does not move on to the next file.
7. **Folders and listings.** Under Everyone a folder is listed if anyone has an active visibility
   edge on it, and a file is listed if anyone has a file in force at it. In a mixed list,
   everything the lenses would list is listed too. Order and paging are as today: folders, then
   files newest first, with the same opaque cursor. A listed file and a click on it agree,
   because the listing uses the walk of rule 4.
8. **Tags and filters.** Filters work as they do today. Today every lens in the list has a voice:
   an item is hidden by an exclude filter if any lens has that tag on it at or above the filter's
   threshold. Everyone adds one more voice. **Which voice is open for James (section 11).** This
   draft is written for the first of two candidates.
   - **(a) Any tag hides (drafted).** Under Everyone an item is hidden if any account has an
     active tag of that name on it. This is one storage read. It does not read the tag's number,
     so a "not nsfw" tag (−1) from a stranger counts as a tag too. Numbers keep their meaning for
     the lenses in the list.
     - _A stranger tags Bob's picture `nsfw`:_ it is hidden under View everyone while the `nsfw`
       filter is on. Bob cannot bring it back by tagging it himself. It shows again when the
       stranger removes the tag, for anyone who switches the filter off, and in any list without
       `everyone`.
   - **(b) The newest tag decides.** Only the newest tag of that name from anyone counts: 0 or
     more hides, below 0 shows. This is "first data we find wins" applied to tags.
     - _Same picture:_ Bob tags it −1 and it shows again for everyone, until someone tags it +1
       again.
   - The trade: under (a) one account can hide any item from the filtered Everyone view and
     nobody else can undo it. Under (b) anyone can undo a wrong tag, and so can the uploader of
     the very thing the filter is meant to hide; (b) also needs a scan that gets slower as an
     item collects tags (section 6.4).
   - Which records are asked: the row's folder or file anchor, and each file record the list
     resolves there (each lens's file, as today, and Everyone's file). Every voice is asked about
     each of them.
9. **The folder Overview follows the same rules.** It is a pane that shows the folder's
   `README.md`. It resolves that file through the same lens list as a click on the file would, so
   under Everyone it shows the newest `README.md` from anyone.
10. **Names for addresses.** The order is: ENS name, then a name from a lens in the list (as
    today), then, under Everyone, the name the address gave itself, then the short address. A name
    that some other account gave to an address never shows under Everyone. This is a "config read"
    in James's sense. The screen shows which kind of name it is.
11. **Blank is not "unreadable".** Only a list with no entries is blank. A list whose entries could
    not be understood (`?lenses=alice.eth` sent straight to the router, a failed ENS lookup in the
    Explorer) is **not** blank and never becomes everyone. The router already keeps such entries as
    an account that matches nothing; the Explorer must show an error state. A list that has
    `everyone` in it and, before it, an entry the router cannot read is refused (400), because
    skipping that entry would serve everyone's file where the link asked for a named account's
    first.
12. **The cap.** `MAX_LENSES` stays 20. `everyone` counts as one entry, so a list is at most 19
    accounts and `everyone`. The router ignores entries past the 20th, as it does today, so
    `everyone` in 21st place is ignored: such a list gets narrower, never wider.
13. **How far a read looks.** There is no fixed limit. Every Everyone read takes one number from
    the caller, its **budget**: the most records the call may open in total. Each list entry,
    placement record and listing row it has to open counts one. When the budget runs out before
    the read can answer, it says so and returns a cursor that continues from the exact record
    where it stopped. Nothing is guessed and nothing is skipped; a caller can always finish by
    calling again. A caller that asks for too much may see the call fail; that is the caller's
    choice. The view publishes a default budget for callers that pass zero, and the router uses
    the same default, because a link cannot carry a choice.
14. **Outside servers.** In every mode, nothing is fetched from a server that a file's author
    chose (an `https://` mirror) until the person clicks a button that names the host. IPFS,
    Arweave and Swarm files load through a gateway, which a file's author cannot choose. But
    today that gateway is fixed when the Explorer is built, and for IPFS and Arweave it is a
    public one (`dweb.link`, `arweave.net`) unless the build sets its own. A visitor cannot yet
    pick their own. So this draft asks once for each gateway host, naming it, and remembers the
    answer on the device. Whether to ask at all is open for James (section 11).

**Still lens-only in this first step:** redirects, sorts, lists and their editions, and names for
things other than addresses. Each needs its own "newest from anyone" reader and none blocks
browsing. Whiteouts need no rule: a whiteout hides what is below it in the list, and nothing is
below `everyone`.

**Three points are open for James (section 11):** the tag rule (rule 8), the gateways (rule 14),
and what "no lens option at all" means. On the last, this design assumes option A: leaving the
lens option out keeps today's defaults. Only a blank list, or the word `everyone`, means
everyone. Today's defaults are: in the router, the caller then the `system` account; in the
Explorer, you, the viewed address, the EFS content account, then `system`.

## 5. What people see in the Explorer

Toolbar with View everyone on:

```
[≡] [ITEM] [ efs://sep/whitepapers/                    ]  [ LENSES: Everyone ▾ ]
[Sort ▾] [Filter] [View everyone ✓]                                    [+ Add ▾]
 Showing files from everyone, newest first. No lens is selected. Filters still apply.   Back to my lenses
```

Lens popover:

```
LENSES
 1  You       0x12…ab    ×
 2  system    0x63…8d    ×
 ────────────────────────────
 [ ] Then everyone (newest first)
 Add a lens  [ name.eth or 0x…        ] [Add]
 [Reset to default]             [View everyone]
```

File details under Everyone:

```
bitcoin.pdf
Placed by 0xAb…12 · 3 Dec 2026 · from Everyone
Other versions at this path ▸
   0xCd…34 · 1 Dec 2026     View
   system  · 19 Jun 2026    View
```

A file stored on an outside server, in any mode:

```
 This file is stored at example.com.
 Loading it shows that server your IP address and what you opened.
 [Load from example.com]
```

Behaviour:

- **View everyone** sets the lens list to blank. The address bar becomes `…?lenses=`, so the view
  can be shared as a link. Pressing it again, or "Back to my lenses", removes the option and
  returns to the default list.
- Removing every row with × also gives a blank list, which is the same state.
- The chip reads "Everyone" for a blank list and "2 lenses + everyone" for a mixed one.
- The one-line notice shows whenever Everyone is in effect. There is no click-through warning
  (James: not needed now). It is a status line, not a dialog.
- The filter drawer is unchanged. `nsfw` and `system` are set to "exclude" by default, as today,
  and a person can switch either off.
- "View" on another version opens the same path with that account as the only lens.
- The folder Overview shows under Everyone like anywhere else (rule 9). If the `README.md` is on
  an outside server, the pane shows the Load button instead of the text.
- A name the address gave itself is marked differently from an ENS name (rule 10).
- When a read ran out of budget before it could answer, the Explorer continues from the cursor a
  few times on its own. If that is still not enough it says "Could not check everything" with a
  "Look further" action, which continues again. It never says "nothing here" for such a read.
- If lens names in the link could not be resolved, the Explorer says so and shows nothing. It does
  not fall back to everyone (rule 11).
- On a chain whose deployed view does not have the new readers, View everyone is hidden and a
  blank list keeps today's empty state.

## 6. Approaches considered

### 6.1 How it is built

**A. New stateless router and view, sharing one library (chosen).** A small internal library
answers "newest from anyone" from kernel readers that are already live on Sepolia. The new
`EFSRouter` and the new `EFSFileView` both compile it in. The Explorer and SDK ask the view;
`web3://` clients ask the router.

- One implementation, so the three surfaces agree at any block.
- No kernel change and no Safe transaction. `docs/CHAINS.md` already treats the views as
  "redeployable at any time" by a plain account.
- Cost: new addresses for the router and the view (section 8.8).

**B. Assemble it in the client from readers that exist today.** No deployment at all.

- The router cannot do this, so `web3://` would disagree with the Explorer, which James ruled out.
- It would put a second copy of the rule in TypeScript.
- A variant keeps one implementation: send the view's code inside each `eth_call` so it runs
  without being deployed. This works on live Sepolia today (it is how section 7 was checked), but
  it adds 5–17 KB to every read and still does nothing for `web3://`. Good as a check, and a
  possible stopgap; not the design.

**C. Add a "placements by path" index to the kernel.** Not needed any more: the newest-file rule
reads cheaply from the list the kernel already keeps.

### 6.2 Which file wins

**Newest file still in force (chosen, rule 4).** Walk the path's list from the newest end and stop
at the first file in force.

- Cheap: about 0.19M gas whether the path has 1 placement or 500 (section 7).
- It pages. "The next newest" is well defined, so "other versions at this path" is the same walk
  continued, and a caller's limit is a real page size.
- A found answer is exact. There is no "found, but a newer one may exist".
- Every upload makes a new file record (`packages/nextjs/lib/efs/uploadOnchainFile.ts` mints the
  DATA fresh each time), so any real update moves its author back to the top.
- The cost is the exception in rule 4: putting an old record back does not move it up. It is
  rare, the person's own lens still shows their choice, and the fix is one save. A "restore"
  action in a client should save a new record that points at the same stored bytes.

**Newest placement still in force (rejected).** Compare the time of every placement in force and
take the latest. It covers the exception above, but the list is not kept in that order, so the
read must look at everything in force: 24M gas at 500 placements against 0.19M. It cannot page,
and it needs large fixed limits that produce "could not check everything" answers on busy paths.

### 6.3 How far a read looks

**Caller's choice, with a cursor (chosen, rule 13).** James's point: reads are paged, the caller
picks the size, and a caller who asks for too much gets a failed call. Future gas changes then
need no contract change.

**One budget for the whole call, not one per list (from the SDK dev's review).** The second draft
gave each list its own limit. But a file found in a path's list can need its own list of
placement records read, so two limits of 32 allowed 1,024 records in one read, and a listing
allowed its two numbers multiplied. With one budget the worst case is the number the caller
chose. When it runs out the cursor holds every position, so the caller continues where the read
stopped and nothing has to be skipped or guessed.

**Fixed numbers in the contract (rejected).** The first draft had 512 / 16 / 256. They existed
because the newest-placement rule could not page.

Where a default is still needed: a `web3://` link is the whole call and cannot carry a choice, so
the router uses the view's published default. It lives in redeployable contracts and can change.

### 6.4 Tags under Everyone

This one is James's call (section 11). Three rules were considered.

**Any tag of that name from anyone hides (rule 8a, drafted and recommended).**

- One storage read per item and filter (the 33,000 row in section 7), however many tags the item
  has. No scan, no cursor, no "could not tell".
- The filter holds against the person it is aimed at: an uploader cannot cancel a flag on their
  own upload.
- It is the existing rule (any voice can hide) with one more voice.
- Cost: one account can hide any item from the filtered Everyone view, and nobody else can undo
  that. Each viewer can still switch the filter off or use a list without `everyone`.
- Cost: it does not read a stranger's number, because the kernel's any-account check does not
  keep it. A stranger's "not nsfw" (−1) therefore counts as a tag, and so does a lens's own −1
  when `everyone` is in the list. The Explorer only writes +1 today (`TagModal.tsx`), so this is
  rare in practice, and a count by sign belongs to the public mode (section 12).

**The newest tag from anyone decides (rule 8b; the first two drafts, from "first data we find
wins").**

- A wrong tag can be answered by anyone with a newer one. So can a right one: the uploader of a
  flagged file tags it −1 and it shows again.
- It needs a scan of the item's tags, newest first, because the kernel has no list of tags by
  item and name. On a folder that list also holds one visibility tag for every account that ever
  uploaded beneath it (`lib/efs/uploadOnchainFile.ts`, the ancestor walk), so ordinary traffic
  pushes a label further back. Each record costs 30,000 to 35,000 gas (section 7): a label 300
  records back costs about 10M gas to find.
- One old tag is enough to make every later read pay for that scan.
- If James chooses it, the view gains a reader shaped like `resolvePlacement`:
  `newestTagFromAnyone(item, tagDefinition, cursor, budget)`, returning
  `(state, weight, attester, tagUID, nextCursor)` with states `None` (0), `Found` (1) and
  `Unknown` (2). An "unknown" answer is continued from the cursor and is never treated as tagged
  or as clean, and listings spend their budget on it.

**Any account's tag at or above the threshold hides (considered).** It reads numbers and cannot
be cancelled by the uploader. But it needs the same scan as 8b, and to answer "nobody says yes"
it must read the item's whole tag list whenever anyone has tagged it at all.

**Count or average everyone's tags (later).** This is the "public" mode. It needs a running count
in the kernel (section 12).

### 6.5 What "blank" covers

**A. Only a blank list or `everyone` means everyone; no lens option keeps today's default
(recommended).** A plain `web3://…/whitepapers/bitcoin.pdf` keeps serving the `system` account's
copy. Everyone is always something a person chose.

**B. No lens option also means everyone.** Simplest to say, and closest to James's point about API
calls. But every plain link and every SDK read without lenses would then show whatever anyone
placed last, so one junk placement would replace the official file on all default links.

This one is James's call (section 11). The design is written for A; B is a small change to the
router's default and the SDK's default, not a different design.

## 7. Measurements

A throwaway probe contract (not in any PR) was run on a local chain against this repo's kernel.
Gas is `estimateGas` for one call, so each figure includes the 21,000 base cost.

The chosen rules:

| Case                                                                | Gas                        |
| ------------------------------------------------------------------- | -------------------------- |
| Newest file, look-ahead 32: one author saved 500 times              | 186,000                    |
| Newest file, look-ahead 32: 100 accounts each with a file in force  | 186,000                    |
| Newest file, look-ahead 1, same path                                | 103,000                    |
| Newest 40 files all removed: look-ahead 32 (answers "look further") | 260,000                    |
| Same path, look-ahead 64 (finds the 41st)                           | 365,000                    |
| File its author also linked into 200 other paths                    | 103,000                    |
| File placed by someone who is not its author                        | 121,000                    |
| Tag check on an item nobody has tagged                              | 33,000                     |
| Newest `nsfw` tag from anyone, item tagged by 1 / 10 / 100 accounts | 88,000 / 134,000 / 164,000 |
| Same item after 20 newer tags of another kind: look-ahead 16 / 64   | not found / 884,000        |

The same run confirmed rule 4's exception: after Alice put her old record back, the winner was
Bob's newer file; after she saved it as a new record, the winner was hers.

For comparison, the rejected rule and today's reads (first probe run):

| Case                                                    | Gas                                                 |
| ------------------------------------------------------- | --------------------------------------------------- |
| Newest placement, 10 placements by 10 accounts          | 518,000                                             |
| Newest placement, 100 placements                        | 4,740,000                                           |
| Newest placement, 500 placements                        | 24,200,000                                          |
| Today's `getFilesAtPath` with 1 / 10 / 20 lenses        | 72,000 / 499,000 / 1,380,000                        |
| Listing check under Everyone, 50 files / 200 files      | 926,000 / 3,580,000                                 |
| Client-side assembly at 500 placements (approach 6.1 B) | 2,002 sub-calls, about 430 KB sent, 500 KB received |

How it was measured: the fixture from `test/EFSFileView.test.ts` (EAS, `EFSIndexer` and
`EdgeResolver` behind proxies) with fresh accounts attesting DATA, PIN and TAG records, then
`estimateGas` on the probe's view functions.

Checked against live Sepolia (read-only, block 12,265,358): the probe's code was run inside an
`eth_call` without deploying it. The newest-file walk found the one placement at
`/whitepapers/bitcoin.pdf` (by `0x11Cb…9912`, 2026-06-24) through the author check, which matches
that account's own slot, and the listing check kept all 40 file anchors in `/whitepapers`. So the
file readers in section 8.1 exist on the live contracts. Rule 8a needs only `hasActiveEdge`, which
the file walk used in this check. The tag scan that rule 8b would need was **not** exercised on
live Sepolia (no `nsfw` tag was found there).

What they mean:

- A normal Everyone read costs less than today's 10-lens read.
- Each extra list entry looked at costs about 2,700 gas; each removed file about 5,000 more.
- A record that has to be fetched and decoded costs far more: about 27,000 gas for a placement
  record (first run: 201 records, 5.4M gas) and 30,000 to 35,000 for a tag record (the last
  row). So the worst case of a call is about its budget times 35,000 gas. The contracts PR must
  measure that figure on the most expensive state it can build.
- The cost no longer grows with how busy a path is. It grows with how far the caller asks to look.
- "Look-ahead" in the table is the probe's own limit: how many entries of one list it read. The
  build uses one budget per call instead (rule 13).
- The tag rows other than the first measure a scan of an item's tags. Rule 8a does not scan; it
  is the 33,000 row. The scan rows are what rule 8b would cost.
- The listing row measured a looser check than this design now uses (section 8.2). Deciding each
  file row with the full walk is estimated at about twice that; the contracts PR measures it.

## 8. The design, part by part

### 8.1 Shared library: newest from anyone

A new internal library (working name `EveryoneLens`). It reads only:

- `EdgeResolver.getTargetsByDefinitionCount`, `getTargetsByDefinition`, `hasActiveEdge`,
  `getActiveEdgeUID`
- `EFSIndexer.getReferencingAttestationCount`, `getReferencingAttestations`
- `EAS.getAttestation`

**Newest file in force** at a path anchor `A`, for records of one schema, from `cursor`, with
`budget` records to spend:

1. Walk the "targets ever placed at `A`" list from the newest end, starting at the cursor. Each
   entry opened costs one unit of budget. The list is read a few entries at a time, so a read
   that finds its answer at the first entry does not pay for the whole budget.
2. Skip an entry with no active edge at `A` (one cheap read).
3. Skip an entry that is not a record of the asked schema. The list holds every target of any
   edge whose definition is `A`, so records of other schemas, and plain addresses, can be in it.
4. For a live entry, check the file author's own placement first
   (`getActiveEdgeUID(author, file, A, PIN)`, one storage read). This answers the normal case and
   the case of a file linked into many other paths.
5. Otherwise read the file's placement records, newest first, one unit each, and take the first
   whose path is `A` and which is still that account's active placement. If every record has
   been read and none qualifies, the entry is not a file in force (its live edge is something
   else, such as a tag) and the walk moves on.
6. Stop at the first placement found. If the walk reached the start of the list, the answer is
   "nothing in force". If the budget ran out first, the answer is "unknown", with a cursor that
   holds both positions: the entry, and how far into that file's placement records the read got.

Both loops draw on the one budget, so a call opens at most `budget` records however the lists
are arranged. Cursor positions count from the old end of lists that only grow, so a continued
walk never repeats or skips a record.

**Everyone's voice on a tag** (rule 8a): `hasActiveEdge(item, tagDefinition)`, one storage read.
That reader counts PINs as well as TAGs, so a file that someone placed at the tag's own path
counts as tagged too. There is no scan, no cursor and no "unknown".

What an account can do against this, and why it is accepted:

- Put records in front of a path's real file that use up a reader's budget: entries that look
  alive but are not placed there, or files with long lists of placements elsewhere. Each costs
  the account one attestation and the reader one unit. A read with the default budget then
  answers "unknown" and the caller continues from the cursor. A plain link cannot continue, so it
  shows the second not-found message (section 8.3) until someone saves a new file, which goes in
  front.
- Tag any item so that a filter hides it under Everyone (rule 8a). One attestation per item.

Neither gives more power than rule 3 already gives everyone: one new record changes what Everyone
shows. A lens is the defence; Everyone has none by design.

### 8.2 `EFSFileView` (new deployment)

| Function                                                                                                                                                       | Change                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolvePlacement(anchor, schema, attesters, thenEveryone, cursor, budget)` → `(outcome, dataUID, attester, placementUID, placedAt, fromEveryone, nextCursor)` | **New.** The one resolver clients call. Lens walk as in `getFilesAtPath` today (including the whiteout terminal), then the library when `attesters` is blank or `thenEveryone` is true.                                                                                                                                                                  |
| `getFilesAtPath(anchor, attesters, schema, cursor, maxItems)`                                                                                                  | Blank `attesters` no longer reverts. It returns everyone's files at the path, one item per file in force, newest file first, with a cursor. Each call spends the default budget. `item.attester` is the placement's author. A list with accounts in it stays lens-only, as today; a mixed list uses `resolvePlacement`. The return type does not change. |
| `getDirectoryPageEveryone(parent, anchorSchema, attesters, excludeTagDefs, minWeights, cursor, maxItems, budget)`                                              | **New.** The listing with Everyone in effect (rules 7 and 8). `attesters` are the accounts in the list and may be blank.                                                                                                                                                                                                                                 |
| `getDirectoryPageFiltered`, `getDirectoryPageBySchemaAndAddressList`                                                                                           | Blank `attesters` no longer reverts; it is the Everyone listing with the default budget.                                                                                                                                                                                                                                                                 |
| `getDirectoryPageByAddressList`                                                                                                                                | Blank `attesters` returns every child anchor, newest first (the same rows as the existing unscoped `getDirectoryPage`), with its existing numeric cursor. This older function has no schema to test with, so it is wider than rule 7: it also returns anchors with nothing in force.                                                                     |
| `everyoneDefaultBudget()` → `budget`                                                                                                                           | **New.** The budget used when a caller passes zero. Proposed: 256, set by the gas test (below).                                                                                                                                                                                                                                                          |
| `everyoneReaderVersion()` → `1`                                                                                                                                | **New.** A constant. One cheap call tells a client whether a chain's view has these readers; an older view reverts.                                                                                                                                                                                                                                      |
| `getDataMirrors`, `getDataMirrorsAllAttesters`                                                                                                                 | Unchanged. Callers pass the winner as the attester.                                                                                                                                                                                                                                                                                                      |

No tag reader is added. Under rule 8a Everyone's voice is the kernel's existing
`EdgeResolver.hasActiveEdge(item, tagDefinition)`, which a client can call directly.

What `resolvePlacement` returns:

- `outcome`, a small enum (`uint8` in the ABI), so no caller has to guess from zeros:
  - `Nothing` (0): every lens was tried and, with Everyone on, the walk reached the start of the
    path's list. Nothing is in force.
  - `Found` (1): the other fields describe the winner.
  - `WhitedOut` (2): an account in the list has a whiteout here (ADR-0055). The search stopped
    there and Everyone was not asked. This is a deliberate deletion; a client must not report it
    as "not found".
  - `Unknown` (3): the budget ran out before a file in force was found. `nextCursor` continues
    the walk from the same record. A client must not report "nothing here".
- `placementUID`: the PIN that placed the winner, so a client can say where an answer came from.
- `fromEveryone`: true when Everyone supplied the winner and no lens did.

Its inputs:

- `attesters` holds at most 20 accounts, or 19 when `thenEveryone` is true (rule 12).
- **Continuing.** A call with a cursor runs the lens walk again and then continues Everyone's
  walk from the cursor. A cursor cannot make a call skip a lens's file or a whiteout; the guard
  in today's `getFilesAtPath` exists for the same reason.
- A continued walk does not see files saved after it began, and each call reads the chain as it
  is at that moment. A client that wants one consistent answer pins the block of its first call
  for the later ones, or starts again.
- **The default budget.** It is chosen so that the most expensive default call the gas test can
  build stays under a stated ceiling. Proposed ceiling: 10M gas (go-ethereum's default limit for
  a read call is 50M; providers set their own). At about 35,000 gas per record that gives 256.
  The contracts PR measures the real figure and sets the number.

Listing details:

- A folder is kept when `EdgeResolver.hasActiveEdge(folder, anchorSchema)` is true. That reader
  counts PINs as well as TAGs, while the lens listing is TAG-only. No any-account TAG-only reader
  exists in the kernel, so Everyone accepts either. The folder phase takes only folder anchors
  (`forSchema == 0`), so a visibility tag that someone puts on a file anchor cannot list that
  file twice.
- A file row is kept when the library finds a file in force at it. This is the same walk the
  resolver uses, so at one block a listed row and a click on it agree.
- Hiding follows rule 8. The lenses' tags count as today (ADR-0054). The records asked are the
  row's anchor, each file record a lens has placed there (as today), and Everyone's file from
  the walk above.
- Without a filter, adding `everyone` to a list never removes a row. With a filter on,
  Everyone's voice counts, so it can hide one.
- Files come from `EFSIndexer.getAnchorsBySchema` (newest first), with the same opaque cursor.
- **Budget.** A row is returned only once it is decided. When the budget runs out the page ends
  early, possibly with no rows, and `nextCursor` holds the position inside the row being
  examined, so the next call continues there. No row is dropped because a read stopped. That is
  why `DirectoryPage` and `FileSystemItem` need no change and no "unknown" row state.

### 8.3 `EFSRouter` (new deployment)

- **Reading the option.** A `lenses` option whose value is empty means everyone. The entry
  `everyone` (exact lower case) turns Everyone on and ends the list. Other entries parse as today;
  one that is not an address stays an account that matches nothing. One new refusal: if the list
  has `everyone` in it and an earlier entry is not an address, the router answers 400 with the
  entry named (rule 11). Today's parser returns the zero address both for an entry it cannot read
  and for a literal zero address, so it gains a way to tell them apart; a literal zero address is
  readable and matches nothing. Entries past the 20th are ignored, as today (rule 12). Lists
  without `everyone` behave exactly as today.
- **No `lenses` option.** Unchanged: `[caller, system]`, or `[caller, address, system]` for an
  address container.
- **Resolving.** `_findDataAtPath` walks the lenses as today, then calls the library with the
  default budget when Everyone is on. Intermediate-folder whiteout checks keep using the
  lenses only.
- **Serving.** Mirror choice and content type use the winner as the attester. Nothing else changes.
- **Next-chunk link.** When the file came from Everyone, the `web3-next-chunk` link carries
  `lenses=<winner's address>` instead of the original value. Otherwise a newer file arriving
  between chunk requests would splice two files. For lens-resolved files the link is unchanged.
- **Not found.** Two distinct bodies, matching the view's outcomes: "Not Found: nobody has a file
  placed here" (`Nothing`), and "Not Found: no file in force among the newest entries checked"
  (`Unknown`). A whiteout keeps the response it has today.
- **Tags.** The router does not filter by tags today and does not start to.
- **Size.** The router is 18,634 bytes of 24,576 today; the probe's whole scan was about 5,000
  bytes including parts the router does not need. A size test guards the limit.

### 8.4 Explorer (`packages/nextjs`)

Lens state:

- `utils/efs/containers.ts` `defaultLensesForContainer` and `components/explorer/ExplorerClient.tsx`
  (lines ~125–175, 247–342): the lens state becomes `{ accounts, everyone }` plus a separate
  "could not resolve" error. `?lenses=` with no value is blank, which is everyone. The word
  `everyone` in the list sets the flag.
- `components/explorer/PathBar.tsx` (lines ~161, 248–311): per-row remove, the "Then everyone"
  row, Add, Reset to default, the chip label. Today Clear and an empty Apply both delete the
  option; blank must become a state the UI can produce.
- `components/explorer/FileActionsBar.tsx`: the View everyone button. A notice line under the
  toolbar.

Reads:

- One helper, `resolveWinner(anchor, lensState)`, calls `EFSFileView.resolvePlacement`. It
  replaces the four hand-written lens walks: `utils/efs/swarmDownload.ts` `readAuthorClaim`,
  `MirrorsPanel.tsx` `resolveDataUID`, the walk in `TagModal.tsx`, and `dataUIDMap` in
  `FileBrowser.tsx` (lines ~1342–1400). It passes the four outcomes
  on, so the screen can tell "deleted by a lens" and "could not check everything" from "nothing
  here".
- **Opening a file under Everyone:** resolve the winner first, then run today's single-lens path
  with the winner as the only lens (`utils/efs/fetchFileContent.ts`, the fingerprint check, the
  mirrors panel). The download, the claim lookup and later chunks then all name the same author.
  The fingerprint comparison itself does not change; only the account asked for the claim does.
- `hooks/efs/useLensesDirectoryPage.ts` (line ~203), `FileBrowser.tsx` (lines ~1257 and 1323) and
  `TopicTree.tsx` (lines ~73–116): call `getDirectoryPageEveryone` when Everyone is in effect,
  instead of returning early. The grid passes the filter drawer's exclude tags as today.
- `TopicTree` passes no exclude tags today, with or without lenses (a known gap in
  `docs/FUTURE_WORK.md`), and with no lenses it calls the unscoped `getDirectoryPage`. Under
  Everyone it passes the drawer's exclude tags. Otherwise the sidebar would show strangers'
  folders that the grid hides.
- The list walk in `FileBrowser.tsx` (line ~1285) is not switched. Lists stay lens-only in this
  first step, so a blank list shows no lists.
- Include filters ("show only items tagged X") are resolved in the client: the include effect in
  `FileBrowser.tsx` (line ~505) builds the set of tagged records, and `dataUIDMap` finds each
  row's file record. With a blank list both return nothing today, so an include filter would
  show no files. Under Everyone each row's record comes from `resolveWinner`, and a row is
  included when a lens has the tag (as today) or `EdgeResolver.hasActiveEdge(record, tag)` is
  true (rule 8a).
- Budgets: the Explorer passes zero, which is the view's default. On `Unknown`, or a listing page
  that ended early, it continues from the returned cursor (section 5).
- `FileBrowser.tsx` (lines ~555, 1354): remove the silent fallbacks to the connected wallet when
  the list is blank.
- `hooks/efs/useItemOverview.ts` (line ~65): the guard that turns the Overview off for a blank
  list goes away. The Overview resolves `README.md` with `resolveWinner` like any file (rule 9).
- `hooks/efs/useDisplayName.ts`: today the order is ENS, then a `name` from the lens list, then
  the short address. Under Everyone it adds the address's own `name` before the short address
  (one slot read, no scan). Its `source` value gains a case for this, and the places that show a
  name mark an ENS name and a self-given name differently.
- `TopicTree` shows one page of 50 folders with no way to load more. Under Everyone that limit
  will be hit, so it gets a "Show more" row.
- The per-chain check for the new readers is one call to `everyoneReaderVersion()`.
- Sorts, list editions, redirects and every write stay as they are. `writerIsTopLens` stays false
  for a blank list.

Second step (can be cut from the first PR): the "Other versions at this path" list, from
`getFilesAtPath` with a blank list.

### 8.5 Outside servers (Explorer, its own PR)

Today the Explorer fetches an `https://` mirror as soon as a file or a folder's `README.md` is
opened. The server learns the visitor's IP address and what they opened. Under Everyone that
server is chosen by a stranger. James's rule covers every mode.

- `utils/efs/fetchFileContent.ts` is the one gate. When the router answers with an `https://`
  mirror and the caller has not passed an approval for that host, it returns "needs approval"
  with the host name and fetches nothing. Every caller (file preview, fullscreen preview,
  Overview pane, fingerprint check) then shows the message and the Load button, and calls again
  with the approval. A caller cannot forget the rule, because the fetch itself refuses. Download
  reuses the bytes already fetched, so it needs no gate of its own. Plain `http://` is never
  fetched today and stays that way.
- The approval is for one load. Remembering a host can come later.
- IPFS, Arweave and Swarm mirrors keep loading through the build's gateway. It is set when the
  Explorer is built: `NEXT_PUBLIC_IPFS_GATEWAY` and `NEXT_PUBLIC_ARWEAVE_GATEWAY`
  (`utils/efs/transports.ts`, defaulting to `dweb.link` and `arweave.net`) and
  `NEXT_PUBLIC_SWARM_GATEWAY` (`utils/efs/swarmDownload.ts`, no default). A visitor cannot change
  it today. So the same gate asks once per gateway host before the first load through it, for
  example "IPFS files load through dweb.link, which sees your IP address and which file you
  open. [Use dweb.link]". The answer is remembered on this device. A setting for the person's
  own gateway is the follow-up (section 11). `magnet:` has no fetch today.
- **Previewed HTML can also call out today.** The HTML preview frames in `FileBrowser.tsx` (lines
  ~2385 and ~2569) use `sandbox="allow-scripts"` with no content policy, so a page's own scripts
  and images can contact any server. They get the same kind of content policy `PdfJsFrame.tsx`
  already has, which allows no network access. The markdown view already drops images
  (`utils/markdown/schema.ts`), so a `README.md` cannot call out that way.
- The builder checks every other place fetched bytes are shown (images, SVG, audio, video, list
  previews) for the same leak and lists what was found in the PR.

This part needs no contract and can ship before the rest.

### 8.6 SDK (for the v1 SDK dev's own design)

- Resolve with `resolvePlacement` for every Everyone read, a blank list and a list ending in
  `everyone` alike. `getFilesAtPath` with a blank list is for listing the copies at a path.
- `fromEveryone` lets an app mark files that no chosen lens vouched for. `outcome` keeps a
  deletion by a lens (`WhitedOut`) and a walk that ran out (`Unknown`, with `nextCursor`) apart
  from "nothing here".
- The caller chooses the budget; zero means the view's default. A call opens at most `budget`
  records, and the worst case is about 35,000 gas per record (section 7; the contracts PR
  replaces this with its measured figure). Size a multicall batch by the sum of its budgets.
- A walk continued from a cursor does not see records saved after it began, and each call reads
  the chain as it is at that moment. Pin the block of the first call for the later ones, or
  start again.
- `placementUID` is the record to cite for where an answer came from. Do not rebuild the winner
  from kernel readers in TypeScript (section 6.1 B).
- At one block, a file row in an Everyone listing and `resolvePlacement` on it agree.
- Under rule 8a there is no tag reader to add: Everyone's voice on a tag is
  `EdgeResolver.hasActiveEdge(item, tagDefinition)`.
- `everyoneReaderVersion()` tells the SDK whether a deployment's view can read Everyone. Against
  an older view a blank list should be a clear "this deployment cannot read Everyone" error.
- Fetching later chunks under Everyone must use the winner's address as the lens (section 8.3).
- The SDK applies the same outside-server rule (section 8.5) through a new approval option. It
  refuses `https://` and `http://` mirrors by default with a typed "needs approval" error that
  names the host, and fetches only the hosts the caller approves. Its existing `allowHosts` is
  only the exception list of its private-address guard and does not carry this rule.
- If James adopts the gateway rule (rule 14), the SDK applies it to its own built-in gateways
  too. Today it fetches through default gateways with no approval step (sdk main `d7059fa`,
  `packages/sdk/src/mirror/transport.ts`): `ipfs.io`, `dweb.link` and `trustless-gateway.link`
  for IPFS, and `arweave.net` and `ar-io.net` for Arweave. An app can override both lists. The
  SDK dev reports that Swarm has no default. Whether the defaults stay as the app developer's
  choice, or the app must name its gateways as it does for Swarm, is for the SDK's own design.

### 8.7 Documents

- **A new ADR**, "A blank lens list means everyone" (it takes the next free number when the build
  starts): the rules in section 4 and the alternatives in section 6. It supersedes in part
  ADR-0031 (an explicit blank list showed nothing), ADR-0039 and ADR-0053 (same point for the
  default chain and a removed `system`). Their Status lines get the usual one-line note; their
  bodies are not edited.
- `specs/overview.md` (Lenses, Read flow), `specs/04-Core-Workflows.md`,
  `specs/03-Onchain-Indexing-Strategy.md` (view list), `docs/CHAINS.md` (after a deploy).
- `docs/FUTURE_WORK.md`: the 2026-06-14 entry is closed with a pointer. Its warning that "empty =
  all is a footgun" still stands at the contract level: code that passes an empty array by mistake
  now gets everyone's data where it used to get a revert. James's ruling accepts that. What limits
  it: rule 11 in the router and Explorer, and `fromEveryone` on every result.

### 8.8 Devnet, Sepolia, and old links

- **Nothing breaks.** The kernel contracts hold the data and sit behind upgradeable proxies owned
  by the Safe. Their addresses do not change and this work does not touch them. The router and the
  file view hold no data and were deliberately deployed without proxies (`docs/CHAINS.md`:
  "stateless, redeployable"). New code for them means new addresses; the old ones stay on chain
  and keep working over the same data.
- **What changes for callers.** The Explorer and the SDK point at the new addresses. A `web3://`
  link carries the router's address, so an old link keeps its old behaviour (blank shows nothing)
  and new links use the new router. Stable link names that survive a router change are ADR-0060
  (proposed, not adopted) and are not part of this work.
- **Shared testing happens on the devnet first.** Before relying on it, check what is deployed
  there: in August it ran its own addresses and not Sepolia's layout.
- **Sepolia comes last,** once the work is merged and James says to deploy:
  `yarn deploy:efs-views --network sepolia` from a funded plain account, `yarn readback:sepolia`
  before and after, then `docs/CHAINS.md`, the `11155111` block of `deployedContracts.ts` and
  `deployments/sepolia/*.json` in one commit (`yarn check:deployments`). WHITEOUT stays off there.
  Before any real deploy, `push-to-client.js` should stop writing into the sibling `client` repo by
  default (PM's request).

## 9. Testing

Contracts:

- Rule 4: newest file wins; an update by an earlier author wins again; delete falls back; the
  exception (an old record put back does not move up; a new record does).
- Rule 5: the author's own placement is found first; a placement by a non-author is found; a file
  linked into many other paths is found.
- Budget: a walk that runs out answers `Unknown` with a cursor; continuing from the cursor
  reaches the same answer as one long walk, including when the budget ends inside one file's
  placement records; reaching the start answers `Nothing`; no call opens more records than its
  budget.
- **Worst-case gas:** a test builds the most expensive state per record it can (live entries
  whose author check misses, files with long placement lists) and asserts that a default-budget
  call stays under the ceiling. Its gas per record goes into the SDK notes (section 8.6).
- Entries that must not win or break the walk: a junk TAG whose definition is the path, a PIN to
  a record of another schema, and an address target.
- A continuation runs the lens walk again: a cursor cannot skip a lens's file or a whiteout.
- A winner with no mirror serves nothing and does not fall through.
- Tags (rule 8a): an untagged item shows; a tag from anyone hides it, whatever its number;
  removing the tag shows it again; a busy folder costs the same one read; a lens's tag is still
  judged by its number; every voice is asked about the anchor, the lenses' files and Everyone's
  file.
- Router: no option, blank, `everyone`, account then `everyone`, entries after `everyone`, an
  unreadable entry alone (must not widen), an unreadable entry before `everyone` (400), a literal
  zero address before `everyone` (served), `everyone` as the 21st entry (ignored), address
  containers, the two not-found bodies.
- Router chunks: a multi-chunk file under Everyone; the next-chunk link names the winner; a newer
  file between chunk requests does not change the file being served.
- Whiteout above `everyone` ends the search; a blank list ignores whiteouts.
- `resolvePlacement`: each of the four outcomes; `placementUID` is the winner's active PIN;
  `everyoneReaderVersion()` is 1; a zero budget means `everyoneDefaultBudget()`; 20 accounts with
  `thenEveryone` is refused.
- **Agreement:** for generated states, `EFSRouter` and `EFSFileView.resolvePlacement` name the
  same file and author, `getFilesAtPath(anchor, [])` lists that file first, and every file row
  of an Everyone listing resolves to `Found`.
- Listings: blank on each listing function; without a filter a mixed list never lists less than
  its lenses alone; paging to the end without repeats, including pages that end inside a row; a
  tagged file anchor is not listed as a folder; gas tests for the default budget.
- A read-only check against live Sepolia for every reader in 8.1.
- Contract size test for the router and the view.

Explorer:

- Unit tests for the lens state (blank, `everyone`, unreadable), `resolveWinner`, the name order,
  the hooks, an include filter under Everyone, the sidebar's exclude tags, and the fallback on a
  chain whose view has no `everyoneReaderVersion()`.
- The outside-server gate: no request leaves before the click, for a file, a `README.md` and a
  download; no request reaches a gateway before its one-time approval, and the answer is
  remembered; the HTML frame cannot reach the network.
- The preview on a local chain with two wallets placing different files at one path, with
  screenshots of View everyone, the notice, the mixed list, the Overview and the file details.

## 10. Order of work

1. This design, approved. Then the new ADR and the spec changes.
2. Explorer PR for outside servers (section 8.5). It needs no contract and can go first.
3. Contracts PR: library, view, router, tests. Regenerates the local-chain block of
   `deployedContracts.ts` (the pin check requires it in the same commit).
4. Explorer PR for Everyone, verified on a local chain.
5. Shared testing on the devnet.
6. Sepolia deploy of the views when James says, and the address commit.
7. SDK slice, designed and built by the v1 SDK dev.

PR #69 is closed with a pointer here; its one line (always send the lens option to the router) is
replaced by "resolve the winner first".

## 11. Decisions

**Settled by James** (his words are in section 2): blank means everyone; the word is `everyone`;
the newest file wins; no fixed limits, the caller chooses; the button is "View everyone" and
filters still apply; Everyone applies to every read and acts like a lens, first data wins;
counting and averaging come later as a separate mode; the Overview follows normal rules; names go
ENS, then EFS name, then address; no request to an outside server without approval; devnet first,
Sepolia when ready.

**Still open:**

1. **No lens option at all.** Keep today's default, so only a blank list or `everyone` means
   everyone (A, recommended), or make "no option" mean everyone too (B)? See 6.5.
2. **Which tags hide under Everyone.** Any tag of that name from anyone (rule 8a, drafted and
   recommended), or only the newest one, judged by its number (rule 8b)? James's "first data we
   find wins" reads most naturally as 8b, and the first two drafts had it. Two reviews changed
   the recommendation: under 8b whoever uploads a thing can cancel a flag on it (PM), and 8b
   needs a scan that slows down as a folder gets busy (builder's check). See 6.4.
3. **IPFS, Arweave and Swarm gateways.** James's rule assumed a person can choose their own node.
   In the Explorer today the gateway is fixed when the site is built, and the IPFS and Arweave
   defaults are public gateways. Drafted, on the PM's recommendation: ask once for each gateway
   host, naming it, and remember the answer on the device; a "my gateway" setting follows later.
   This is the closest reading of "No outbound HTTP calls anywhere unless the user approves", and
   it costs one click per gateway, not one per file. The alternative is to leave gateway loads as
   they are in this step, because a file's author cannot choose the host.

**Calls made here that James can overrule:**

- Redirects, sorts, lists and their editions, and names for things other than addresses stay
  lens-only in this first step.
- The default budget (256 records, tested against a 10M gas ceiling), and no option in a link to
  change it yet.
- A listing decides each file row with the full walk, so a listed row and a click agree. It
  costs about twice the looser check.
- Previewed HTML loses network access (section 8.5).
- The approval for a host that a file's author chose is for one load and is not remembered. The
  approval for a gateway is remembered on the device.
- A one-line notice and no click-through.
- The router refuses a list with `everyone` in it that has an unreadable entry before it.
- "Other versions at this path" as a second step.
- Closing #69.

## 12. Later: the "public" mode, and how this design leaves room for it

James's longer plan is a browsable public view of the whole database with community moderation:
tags carry a signed number, so many accounts can say yes or no, and a client can use the count or
an average. He also recalls designing an on-chain count of positive and negative tags with a
running average. The PM traced it. The count is in the v2 tag design: for each place and thing,
the v2 index keeps its authors and how many of them currently say yes (planning
`Reviews/2026-11-25-tag-model-spec.md`, "Counts"). No running average has been designed; the v2
discussion leaves "the first, an average, a count of taggers" to the app
(`Reviews/2026-11-25-tag-discussion-round-3.md`). v1 has neither. Its kernel keeps each account's
own tag and number, and whether anyone has an active edge on an item, and its spec leaves
aggregation to indexers and clients (`specs/02-Data-Models-and-Schemas.md`, Tags).

What this design does so that mode can come later without breaking anything:

- `everyone` keeps the meaning given in section 4. A crowd mode gets its own word, so no existing
  link changes meaning.
- Rule 8a reads no numbers from strangers. When a count by sign exists, the crowd mode can read
  them properly, and nothing stored today has to change.
- The view returns facts (who, when, which number). Deciding what to show stays in the client's
  filter, where a new rule needs no redeploy.
- The readers are in redeployable contracts. A kernel count, if added, is a separate upgrade
  through the Safe, and a new view can read it.

Ideas recorded for that work, none decided:

- **Count accounts by sign; do not average raw numbers.** With an average, one account posting
  +1,000,000 outweighs a thousand −1s.
- **One vote is a majority when nobody else has voted,** which is the usual state. A trusted voice
  ahead of the crowd (a lens, the EFS defaults, the file's author) settles an item with one tag.
- **Let filters pick the winner:** show the newest file that passes the filters. One `spam` tag on
  a vandal's version then brings the previous good one back.
- **Cheap moderation:** a bot can publish its whole label list as one file, or sign labels
  off-chain, and clients subscribe, the way ad-block lists work.
- **Weight votes** by a web of trust that starts from the viewer, or by proof-of-personhood
  attestations.
- **An operator blocklist** for whoever hosts an Explorer, for content that is illegal and not
  just unwanted.
- **Names:** a first-come EFS name invites squatting and lookalike characters; icons (ENS avatar,
  EFS picture, generated icon) follow the same order as names.
- Smaller: remember an approved host; a "my gateway" setting; a budget option in links; stable
  link names (ADR-0060).

Prior art worth reading before that design (pointers from memory, not checked against sources):
Bluesky's labelers and "stackable moderation"; Masnick's "Protocols, Not Platforms"; filter lists
(EasyList, the IPFS gateways' denylist, Usenet NoCeM); Slashdot's scores and meta-moderation;
Community Notes' bridging algorithm; web-of-trust systems (Freenet's plugin, Advogato,
EigenTrust); proof of personhood (Humanode, World ID, BrightID, Gitcoin Passport); deposit-based
curation (token-curated registries, Kleros Curate); Douceur, "The Sybil Attack" (2002).

## 13. Left to the builder

- Library and function names, and how the library is shared between the two contracts.
- How many entries a walk reads from a list at a time.
- How the Everyone listing reuses the two-phase walker and cursor in `EFSFileView`.
- The cursor's encoding for `resolvePlacement`, for a blank-list `getFilesAtPath`, and for a
  position inside a listing row.
- How the router's parser reports an entry it could not read.
- How many times the Explorer continues on its own before it offers "Look further".
- Exact control layout and wording in the lens popover and the Load message, within section 5.
- How a self-given name is marked on screen.
- Whether the Explorer keeps the previous lens list to restore after View everyone, or returns to
  the default.

## 14. Limits and risks

- Everyone is unfiltered by lenses. Anyone can make their file the newest at any path with one
  upload. That is the feature; the notice says so, `fromEveryone` lets apps mark it, and filters
  and lenses are the defence.
- Under rule 8a anyone can hide any item from the filtered Everyone view with one tag, and only
  that account can undo it. A viewer can switch the filter off or use a list without `everyone`.
- Under Everyone the top of a popular path belongs to whoever wrote last. "Other versions" is the
  way back until the public mode exists.
- An old record put back does not return to the top (rule 4).
- With enough attestations (256 at the proposed default) an account can make a default read of
  one path answer "unknown" (section 8.1). A caller continues from the cursor. A plain link
  cannot, and shows a not-found message until a new save goes in front.
- A walk continued from a cursor does not see what was saved after it began (section 8.2).
- A self-given name can imitate someone else's. It is marked as self-given and never outranks ENS.
- IPFS and Arweave files load through a gateway fixed when the Explorer is built, which by
  default is a public one. The person approves it once and cannot yet replace it (rule 14).
- The numbers in section 7 come from a local chain and from a probe written before the one-budget
  rule. The gas tests in the contracts PR are the real gate.
