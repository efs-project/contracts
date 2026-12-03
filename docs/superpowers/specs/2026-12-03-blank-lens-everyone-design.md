# "View everyone": a blank lens list means everyone — v1 design

**Status:** Draft for James's approval, revised after his feedback of 2026-12-03 and three reviews (v1 SDK dev, v2 PM, a builder's read of the code), then extended with on-chain vote counts at his direction and checked against the tag resolver's code. Nothing here is built.
**Date:** 2026-12-03
**Author:** Claude Fable 5.2 (v1 contracts dev)
**Permanence tier:** Durable (router and view behaviour, public read API, one upgrade of the tag resolver, one new contract). No schema change.
**Related:** ADR-0016, ADR-0031, ADR-0039, ADR-0041, ADR-0042, ADR-0048, ADR-0053, ADR-0054, ADR-0055, ADR-0034, ADR-0056, ADR-0060, `docs/FUTURE_WORK.md` ("Empty lens list = all data", 2026-06-14), PR #69 (held).

## 1. Summary

A lens list answers "whose data do I want to see?". Today a blank list shows nothing. After this
change a blank list shows **everyone's** data, and the same rule holds in the `web3://` router, the
read views the SDK calls, and the Explorer.

The design has two ideas.

**`everyone` is one more lens, always last in the list.** For files, folders and names its answer
is the newest data from anyone.

- `web3://<router>/whitepapers/bitcoin.pdf?lenses=` serves the newest file anyone has placed at
  that path.
- `…?lenses=0xd8dA…6045,everyone` serves that account's file if it has one, otherwise the newest
  from anyone.
- The Explorer gets a **View everyone** button and an "Everyone" row at the bottom of the lens
  list. Filters keep working. The button only changes whose data is shown.
- Nothing is fetched from a server that a file's author chose until the person clicks.

**For tags, Everyone's answer is a vote.** A new contract counts, for every item and tag name, how
many accounts say yes (a number of 0 or more), how many say no (below 0), and the total of their
numbers. Under Everyone a tag applies when at least half of the voters say yes. With the `nsfw`
filter on, a picture is hidden when half or more of the accounts that voted call it nsfw. A lens
in the list still decides on its own, as today. The crowd is asked only about files and folders
that Everyone supplied; what a lens supplies is judged by the lenses (drafted, open in section 11).

What gets built: a new stateless `EFSRouter` and `EFSFileView`, a new vote counter contract, and
one upgrade of the tag resolver (`EdgeResolver`) so that it tells the counter about every tag made
or removed. The schemas are not touched. On Sepolia the upgrade is a Safe transaction. A typical
Everyone read costs about 0.2M gas, and counting adds about 2% to 3% to the cost of a tag and
about 9% to removing one (section 7).

Three points are still open for James (section 11).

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

On counting votes (later the same day):

> For everyone I think we should go ahead and try to keep track of how many addresses voted true
> and false for a tag onchain. And also keep an average number onchain. Then we can try a
> rudimentary version of the crowdsourced moderation system.

> it should be a new contract that the tag resolver calls to update counts when a tag is made or
> revoked.

> Two boolean values of num true (>= 0) and num false (< 0) votes. This lets us calculate an
> average score for all address (57% think this is nsfw). And a numeric average that keeps a
> rolling sum of all raw values and gives the raw average which might be useful for something.

> \>= 50% applies the tag. So 50% saying nsfw would hide if nsfw filter is on. For normal lenses
> then yes having the tag applied by someone in the lens list just wins.

> "ties hide" sounds like "if the tag applies" which sounds right. 50% being tag is applied allows
> for some forward progress even during contentions.

> Tags should be apply or not apply with max + or - values in background in default UI with maybe
> an advanced button that lets the use specify the value.

> Lets just do this in one piece so it can be tested and evaluated as a whole.

On old tags and on upgrading the counter:

> Let's just reset all tags or just use/ignore old data if it doesn't cause problems. There's no
> real data yet as nobody is using EFS for real yet.

> This also allows us to upgrade the tag helper contract later as a new version would have an init
> step where it gets all its data ready even with old data. We should use our "any user can pay a
> portion of the gas / compute" to update it like we do for list sorting [...] Though upgrading it
> will need a proxy since the tag attestation resolver can only point to one address which
> prevents direct upgrades.

On the kernel rule that tags' numbers are not read (ADR-0041 section 3, ADR-0054):

> The existing kernel rule isn't useful so supercede it.

On gateways and plain links:

> I want the user to be able to configure their gateways but that can be outside the scope of this
> work.

> a link with no lens supplied should default to public view.

## 3. Goals, non-goals, anti-goals

**Goals**

1. A blank lens list means everyone, in the router, the views and the Explorer.
2. `everyone` can also be the last entry of a lens list, and behaves like one more lens.
3. One rule for what Everyone answers, computed by one piece of code, so the Explorer, the SDK and
   a `web3://` link cannot disagree.
4. No fixed scan limit in the read API. The caller gives each read a budget and can continue from
   a cursor. A default exists only for callers that cannot choose, such as a link.
5. Votes on tags are counted on chain: yes, no and the total, for every item and tag name, kept
   exact as tags are made, changed and removed.
6. A first, simple crowd rule: under Everyone a tag applies when at least half of the voters say
   yes.
7. A "View everyone" control, and a plain statement on screen that no lens is filtering the view.
8. No request to a server chosen by a file's author without the person's click.

**Non-goals**

- No schema change, and no new index inside the kernel contracts. The tag resolver gains the
  counter's address and one call to it, and nothing else.
- No defence against one person voting from many addresses. Votes are counted per address. This
  is known and accepted for a first version (section 14).
- No reputation, weighting or spam scoring.
- Who writes does not change. The author of a write is always the connected wallet.
- A "View all" that also switches filters off. The name is left free for it.
- A setting for the person's own gateways. James wants it; it is separate work.
- v2. It is decided separately (planning `Decisions.md`, 2026-12-03).

**Anti-goals**

- A link that names a lens must never widen to everyone by accident (rule 11).
- No second implementation of the Everyone rule in TypeScript.
- No silent absence: when a read stopped before it could know, the caller is told.
- A count is never read as exact before it is (section 8.9).

## 4. The rules

1. **The list.** A lens list is zero or more accounts in order, optionally ending with the word
   `everyone`. `everyone` is always last; anything written after it is ignored.
2. **Blank means everyone.** A list with no entries behaves exactly like the list `everyone`.
3. **Everyone is one more lens.** Entries before it are asked first, exactly as today. When it is
   Everyone's turn, its answer is the newest data from anyone. For tags its answer is a vote
   (rule 8).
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
8. **Tags and filters.** A tag is a vote. Each account has one vote per item and tag name: its
   tag's number, where 0 or more means yes and below 0 means no. Removing the tag withdraws the
   vote. Tagging again replaces it.
   - **A lens decides on its own, as today.** If a lens in the list has the tag on the item with
     a number at or above the filter's threshold, the tag applies. Nothing the crowd says changes
     that.
   - **A lens that says no also decides.** If no lens applies the tag but a lens in the list has
     the tag with a lower number, the tag does not apply and Everyone is not asked. With the
     usual threshold of 0, a lower number is a no. A lens comes before Everyone, for tags as for
     files.
   - **The crowd judges only what the crowd supplied (drafted; open in section 11).**
     Everyone's vote is asked about a row only when Everyone supplied it: a file row where no
     lens in the list has a file, or a folder that no lens in the list lists. A file or folder
     that a lens supplies is judged by the lenses alone, as today.
     - _The EFS content account's `/whitepapers/` folder, default list ending in everyone:_ a
       stranger tags it `system`. It still shows, because a lens supplies it. Without this
       rule one tag from any account would hide it from every default visitor.
     - _A stranger's picture in that folder:_ Everyone supplies it, so the crowd's vote on
       `nsfw` decides.
     - _View everyone (a blank list):_ Everyone supplies every row, so the crowd decides
       everywhere.
   - **Otherwise Everyone decides by vote.** The tag applies when at least one account has voted
     and at least half of the votes are yes.
     - _1 yes, 0 no:_ applies. _1 yes, 1 no:_ applies (exactly half). _1 yes, 2 no:_ does not.
     - _A stranger tags Bob's picture `nsfw`:_ it is hidden under View everyone while the `nsfw`
       filter is on. Bob votes no: still hidden, because half say yes. A third account votes no:
       it shows again.
   - "Applies" means the same for every filter. An exclude filter hides the item; an include
     filter shows it.
   - Which records are asked. For a folder row, the folder's anchor. For a file row, the file
     records and never the anchor, as today (ADR-0054): each file a lens has placed there, or,
     when no lens has one, Everyone's file.
   - What people see: the two counts and the share of yes ("57% of 7 say nsfw"). The average of
     the numbers is kept and shown too, but it never decides anything, because one very large
     number would outweigh many small ones, and apps differ in the size of number they write.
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
15. **No lens option at all.** James ruled that a link with no lens option shows the public view.
    This draft reads that as: **today's default accounts first, then everyone.** In the router
    that is the caller, the `system` account, then everyone. In the Explorer it is you, the
    viewed address, the EFS content account, `system`, then everyone.
    - _`web3://<router>/whitepapers/bitcoin.pdf` with no option:_ it serves the `system`
      account's copy, as today. A path where only strangers have placed a file used to answer
      "not found" and now serves the newest of theirs.
    - The stricter reading is "everyone only": the newest file from anyone, even where `system`
      has one. Then one upload by a stranger changes what every plain link to that path serves.
      Which reading James means is open (section 11).

**Still lens-only in this first step:** redirects, sorts, lists and their editions, and names for
things other than addresses. Each needs its own "newest from anyone" reader and none blocks
browsing. Whiteouts need no rule: a whiteout hides what is below it in the list, and nothing is
below `everyone`.

**Three points are open for James (section 11):** which reading of rule 15 he means, whether
the gateways ask once in this step (rule 14), and whether the crowd may hide what a lens
supplies (rule 8).

## 5. What people see in the Explorer

Toolbar with View everyone on:

```
[≡] [ITEM] [ efs://sep/whitepapers/                    ]  [ LENSES: Everyone ▾ ]
[Sort ▾] [Filter] [View everyone ✓]                                    [+ Add ▾]
 Showing files from everyone, newest first. No lens is selected. Filters still apply.   Back to my lenses
```

Lens popover (the default list has "Then everyone" ticked, rule 15):

```
LENSES
 1  You       0x12…ab    ×
 2  system    0x63…8d    ×
 ────────────────────────────
 [x] Then everyone (newest first)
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

Tags on a file or folder:

```
 nsfw    57% yes · 7 votes (4 yes · 3 no) · average +9,362    [Apply] [Not apply]
 cats    100% yes · 2 votes · your vote: yes                  [Not apply] [Remove my vote]
 old     not counted yet                                      [Count votes]
 [Add a tag…]                                                 [Advanced: set a number]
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
- **Voting.** "Apply" writes the tag with the largest yes number (+65,535) and "Not apply" with
  the largest no number (−65,535). "Remove my vote" revokes the tag. "Advanced" lets the person
  type the number. Each tag shows its share of yes, its counts and its average.
- "Count votes" appears on a tag that is not counted yet, in place of the vote buttons. It runs
  the catch-up for that one tag, paid by whoever clicks (section 8.9), and the vote buttons
  appear when it is done. Until a tag is counted, any live tag of that name applies it, so a
  "Not apply" vote there would keep it applied.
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
- The Everyone reads need no kernel change. `docs/CHAINS.md` already treats the views as
  "redeployable at any time" by a plain account. (Counting votes is a separate part with its own
  contract and one resolver upgrade: sections 6.4 and 8.9.)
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

**Count the votes on chain; half or more yes applies the tag (James's choice, rule 8).**

- The counter keeps three numbers for each item and tag name: accounts saying yes, accounts
  saying no, and the total of their numbers. Reading them is one call whether 3 accounts voted
  or a million, because they are updated on every vote. Nothing is scanned at read time.
- **Why the total and not the average.** The average is the total divided by the number of
  votes, worked out when it is read. A stored average could not be updated without the count
  anyway, and it would drift from rounding.
- **Why the counts decide and the average does not.** In a vote each account counts once. In an
  average one account's +65,535 outweighs thousands of −1s.
- **Why half is enough.** The usual dispute is one flag against one objection, and the objection
  usually comes from the uploader. If it took more than half, any uploader could cancel any flag
  alone. With "at least half" a flag stands until two accounts disagree.
- **The numbers' size.** Each number is cut to −65,536…65,535 before it enters the total. That
  is the width v2 settled on ("the protocol defines only the sign; apps define the size"). The
  tag itself keeps whatever number it was given.
- It does not stop one person voting from many addresses (section 14).

**Whom the crowd may judge.** With a filter on and a list that ends in everyone, three rules
were weighed:

- **Only what Everyone supplied (drafted, rule 8).** Rows a lens supplies are judged by the
  lenses, as today. Adding `everyone` to a list then never removes a row, and strangers cannot
  hide the default accounts' content. v2's tag design agrees on the principle: "Only lens
  authors can hide things" (planning `Reviews/2026-11-25-tag-model-spec.md`, 3.2).
- _Everything, whenever no lens has voted._ This carries v2's lens-first order (3.1 of the same
  spec) over to filters. v2 itself never lets its public tier hide anything; there a stranger's
  yes can only add a row. One tag from any account would then hide a default account's folder
  or file from every default visitor, until two accounts vote no or a default account votes no
  on that record. On Sepolia each vote costs about 4.7M gas, and the defence has to be
  repeated for every record and tag name.
- _Everything, once a minimum number of accounts has voted._ The caller would choose the
  number. It only raises the price a little, because addresses are free.

**Where the counting lives.**

- **A new contract that the tag resolver calls (James's choice).** The counting can be replaced
  or reset without touching the resolver again, and the resolver itself still does not judge a
  tag's number: it passes the old and new numbers on.
- Inside the tag resolver: fewer parts, but every change to the counting would be a kernel
  upgrade.
- A side contract that anyone asks to count a tag: no Safe transaction at all, but its counts go
  stale when a tag is removed and nobody tells it.

**Rules that were set aside.** Before James asked for counts, three ways to answer without one
were considered:

- _Any tag of that name from anyone applies._ One storage read. It survives as the fallback for
  an item whose old tags have not been counted yet (section 8.9), because it errs toward hiding.
- _The newest tag from anyone decides._ The uploader of a flagged file could cancel the flag,
  and it needed a scan of the item's tags that slows down as a folder gets busy.
- _Any account's tag at or above the threshold applies._ The same scan, and worse.

### 6.5 What a link with no lens option shows

James ruled: "a link with no lens supplied should default to public view." There are two ways to
build that.

**B2. Today's defaults first, then everyone (drafted, recommended).** The official copy keeps
winning where there is one, and everything else becomes visible by default.

**B1. Everyone only.** The simplest to say. But every plain link then serves whatever anyone
placed last, even over the `system` account's file. For a web page served through `web3://` that
means anyone can replace the page.

This is James's call (section 11). The difference between the two is the default list in the
router, the Explorer and the SDK, not a different design.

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
file readers in section 8.1 exist on the live contracts. No `nsfw` tag was found on live Sepolia,
so there are no old votes of that kind to catch up there.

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
- The tag rows measure the rules that were set aside (section 6.4). The first one, 33,000, is
  also the cost of the fallback for an item whose old tags are not counted yet.
- The vote counter was measured in a third probe run (below).
- The listing row measured a looser check than this design now uses (section 8.2). Deciding each
  file row with the full walk is estimated at about twice that; the contracts PR measures it.

**The vote counter (third probe run).** A copy of `EdgeResolver` with the call added, and a
minimal counter behind a transparent proxy, were run next to the unchanged contracts on a local
chain. Gas is the whole transaction, from its receipt. **The local chain uses the older storage
prices (a new slot costs 22,100 gas). Sepolia does not; see below the table.**

| Case                                                        | Today     | With the counter | Added  |
| ----------------------------------------------------------- | --------- | ---------------- | ------ |
| A tag: first vote ever on the item and tag name             | 1,273,968 | 1,308,878        | 34,910 |
| A tag: a second account votes on the same item and name     | 1,011,331 | 1,028,946        | 17,615 |
| The account changes its vote                                | 595,835   | 614,089          | 18,254 |
| The account removes its vote                                | 188,074   | 205,241          | 17,167 |
| Upload's visibility tags, one new folder                    | 1,038,146 | 1,073,059        | 34,913 |
| Upload's visibility tags, two new folder levels             | 1,887,158 | 1,947,996        | 60,838 |
| Upload's visibility tags, one existing folder (new account) | 761,451   | 779,059          | 17,608 |
| Upload's visibility tags, two existing folders              | 1,338,568 | 1,364,796        | 26,228 |
| Upload's visibility tags, three existing folders            | 1,981,862 | 2,016,688        | 34,826 |

- The counter adds about 17,000 to 18,000 gas to a vote, and about 35,000 to the first vote ever
  on an item and tag name. That is 1.7% to 3.4% of what a tag write costs today, and 9% of a
  removal (17,167 on 188,074). Later tags in one transaction pay less (about 9,000 each, or
  26,000 for a first vote), because the counter is already loaded.
- An upload pays it once per visibility tag it writes: one for each folder the account has not
  tagged before. The rows above are that step of an upload on its own.
- **Sepolia already runs the newer storage prices** (Glamsterdam, EIP-8037, live there since
  2026-10-06; recorded in the v2 contracts repo, `docs/GAS-SCHEDULES.md`). A new storage slot
  costs about 110,020 gas there and a rewrite 12,100. So on Sepolia today every write in the
  table costs several times more. A read-only estimate against live Sepolia (block 12,265,844,
  nothing sent) gives about 4.73M gas for a first tag by a new account on a file record, and
  about 3.91M for one visibility tag on an existing folder. An estimate is the gas limit a
  sender needs, a little above the gas used.
- On Sepolia's prices the counter adds about 123,000 gas to a first vote and about 25,000 to a
  later one. These two figures are worked out from the price table and not measured. They are
  about 2.6% and under 1% of the write.
- The reads in this design (the Everyone walk, `votes`, `tagVerdict`) cost the same on both
  price tables.
- Catch-up costs about 30,500 gas for each TAG record on the item, whatever its tag name. That
  is nearly all reads, so it holds on Sepolia too. A call capped at 16.7M gas covers about 500
  records.
- Size: the call adds 436 bytes to `EdgeResolver` (12,023 to 12,459 of 24,576). The probe's
  counter is 4,316 bytes.
- The same run checked the counting itself against a hand count: a change of side, the removal
  of a tag that was already replaced, numbers cut at both ends, zero as a yes, and an old item
  caught up in two calls with a new vote arriving before the catch-up.
- The probe's counter is a minimal one. The contracts PR measures the real one.

**An upload on Sepolia today, without this design** (read-only simulation against live Sepolia
on 2026-12-03, blocks 12,265,865 to 12,265,890, from a new account; nothing sent). It is here
because a vote and an upload are the same kind of write, and both depend on what Sepolia now
charges.

| Transaction of a 4,096-byte on-chain upload into one new folder | Gas on Sepolia |
| --------------------------------------------------------------- | -------------- |
| New folder record                                               | 4,020,456      |
| File bytes stored as contract code (one 4,096-byte chunk)       | 6,543,264      |
| Chunk manager contract                                          | 812,612        |
| DATA record                                                     | 1,069,738      |
| MIRROR, three key records and three properties (one batch)      | 16,969,828     |
| File record                                                     | 4,099,648      |
| Placement pin and three property pins (one batch)               | 15,761,495     |
| Two visibility tags                                             | 6,973,247      |
| **Total, eight transactions**                                   | **56,250,288** |

- A full 24,000-byte chunk of file bytes is 37,323,833 gas on Sepolia, against 5,244,489 on the
  older prices. The same upload with a 24,000-byte file totals 87,030,857.
- The content upload script (contracts PR #48, not merged) stores no bytes on chain; it records
  IPFS addresses. One new file in one new folder is six transactions and 49,005,660 gas.
- Every transaction fits Sepolia's block (200,000,000 gas). Two need a gas limit above 2^24
  (16,777,216): the seven-record batch and a full chunk. The simulation, which applies the
  chain's validity rules, accepts them with a higher limit.
- Sepolia mines such transactions every day. In blocks 12,265,862 to 12,265,901, 77 of 5,587
  transactions carried a gas limit above 2^24, and the largest (65,131,473) succeeded using
  53,837,619 gas. The v2 PM's scan of 400 blocks found the same. What has not been tried is a
  wallet (section 14).
- Sepolia has no `data` transport record, so the Explorer's inline path for small files is off
  there and every on-chain upload stores its bytes as contract code.
- **The devnet charges the older prices.** It is anvil 1.10.0 on a fork of Sepolia from before
  the change. One write to a new storage slot costs 43,106 gas there and 126,105 on Sepolia; a
  24,000-byte code deploy costs 5,244,489 there and 37,622,322 on Sepolia (gas estimates, same
  day).

## 8. The design, part by part

### 8.1 Shared library: newest from anyone

A new internal library (working name `EveryoneLens`). It reads only:

- `EdgeResolver.getTargetsByDefinitionCount`, `getTargetsByDefinition`, `hasActiveEdge`,
  `getActiveEdgeUID`
- `EFSIndexer.getReferencingAttestationCount`, `getReferencingAttestations`
- `EAS.getAttestation`
- the vote counter's `votes` (section 8.9)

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

**Everyone's voice on a tag** (rule 8): one call to the vote counter, `votes(item, tagDefinition)`
(section 8.9). The tag applies when the tag is counted, at least one account has voted, and yes
is not less than no. There is no scan, no cursor and no "unknown".

For a tag that was put on the item before the counter existed and has not been counted yet, the
voice is the kernel's `hasActiveEdge(item, tagDefinition)`: any live tag of that name applies.
That reader counts PINs as well as TAGs and takes no notice of the number, so it errs toward
hiding.

What an account can do against this, and why it is accepted:

- Put records in front of a path's real file that use up a reader's budget: entries that look
  alive but are not placed there, or files with long lists of placements elsewhere. Each costs
  the account one attestation and the reader one unit. A read with the default budget then
  answers "unknown" and the caller continues from the cursor. A plain link cannot continue, so it
  shows the second not-found message (section 8.3) until someone saves a new file, which goes in
  front.
- Vote on any item's tag. One address is one vote. A lone flag hides a row that Everyone
  supplies, under a filter, until two accounts object, and a person with many addresses has
  many votes (section 14). It cannot hide a row that a lens supplies (rule 8, drafted).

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
| `tagVerdict(item, tagDefinition, attesters, thenEveryone, minWeight)` → `(applies, decidedBy)`                                                                 | **New.** Rule 8 for one record and one tag name. The listings run the same code, so a filter in a listing and a filter in a client agree.                                                                                                                                                                                                                |
| `getDataMirrors`, `getDataMirrorsAllAttesters`                                                                                                                 | Unchanged. Callers pass the winner as the attester.                                                                                                                                                                                                                                                                                                      |

`tagVerdict` is the rule; the vote counter holds the numbers. A client that wants to show the
counts reads them from the counter (section 8.9).

What `tagVerdict` returns:

- `applies`: whether the tag applies to this record for this lens list.
- `decidedBy`, a small enum, so a screen can say why:
  - `Nobody` (0): no lens has the tag and, with Everyone on, nobody has voted. Also when the tag
    is not counted yet on this item and nothing live is attached under its name. Does not apply.
  - `LensYes` (1): a lens in the list has the tag with a number at or above `minWeight`.
  - `LensNo` (2): no lens says yes and a lens in the list has the tag with a number below
    `minWeight`. Everyone was not asked.
  - `Vote` (3): Everyone's vote decided, from the counter.
  - `Uncounted` (4): the tag is not counted yet on this item and something live is attached
    under its name, so the fallback applies it.
- With `thenEveryone` false and a list of accounts, only the first three can come back, and the
  answer is the same as today's.
- `thenEveryone` says whether the crowd may be asked about this record. A listing passes true
  only for a row that Everyone supplied (rule 8).
- The resolver's reader needs the record's schema. The view looks it up itself (one EAS read; an
  address has none), so a caller does not pass it. A listing already knows it.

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
- Hiding follows rule 8, through the same code as `tagVerdict`. A folder row is judged on its
  anchor. A file row is judged on its file records and never on its anchor, as today
  (ADR-0054): each file record a lens has placed there, and the row is hidden when the tag
  applies to any of them. When no lens has a file there, the one record is Everyone's file from
  the walk above.
- Everyone's file is never added to a row that a lens supplies. Otherwise a stranger could save
  a newer file at a lens's path, tag that file, and hide the lens's row.
- The crowd is asked only about a row that Everyone supplied (rule 8): a file row whose winner
  came from Everyone, or a folder on which no lens in the list has a visibility tag. The
  filter's threshold (`minWeights`) is for the lenses' tags; the vote goes by the sign alone.
- Adding `everyone` to a list never removes a row, with or without a filter. It adds the rows
  that only Everyone supplies, and a filter can hide those.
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
- **No `lenses` option.** Today's default accounts, then everyone (rule 15): `[caller, system,
everyone]`, or `[caller, address, system, everyone]` for an address container. If James means
  "everyone only", this becomes a blank list and nothing else in the router changes.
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
- **Tags.** The router does not filter by tags today and does not start to. A link serves the
  winner's file whatever the crowd has voted; filters are the client's job.
- **Size.** The router is 18,634 bytes of 24,576 today; the probe's whole scan was about 5,000
  bytes including parts the router does not need. A size test guards the limit.

### 8.4 Explorer (`packages/nextjs`)

Lens state:

- `utils/efs/containers.ts` `defaultLensesForContainer` and `components/explorer/ExplorerClient.tsx`
  (lines ~125–175, 247–342): the lens state becomes `{ accounts, everyone }` plus a separate
  "could not resolve" error. `?lenses=` with no value is blank, which is everyone. The word
  `everyone` in the list sets the flag. With no `lenses` option at all, the default list now ends
  in everyone (rule 15).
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
  included when `EFSFileView.tagVerdict` says the tag applies (rule 8). The client does not
  rebuild the rule.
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
- Sorts, list editions, redirects and every write except tagging (below) stay as they are.
  `writerIsTopLens` stays false for a blank list.

Voting (section 5):

- `components/explorer/TagModal.tsx` writes a tag with the number 1 today. It becomes the voting
  panel. "Apply" writes the TAG with +65,535 and "Not apply" with −65,535. "Remove my vote"
  revokes the account's tag. "Advanced" takes a number from −65,536 to 65,535. A second vote by
  the same account replaces its first; the resolver already works that way.
- For each tag the panel reads `votes(item, tag)` from the counter and shows the share of yes,
  the two counts and the average. It shows the connected account's own vote from that account's
  active tag.
- When the counter says the tag is not counted yet, the panel says so, shows no numbers and
  offers no vote buttons. Its "Count votes" button calls the counter's `catchUp` for that item
  and tag from the connected wallet (section 8.9). The vote buttons appear once it is counted.
- **Which tags the panel lists.** Today the modal lists only the connected account's own tags.
  The panel lists every tag name under `/tags/` that anyone has attached to the record, from
  the resolver's `getEdgeDefinitions`, and marks which of them apply for the current list
  (`tagVerdict`). The `/tags/` check the modal already makes stays, because that list also
  holds pin definitions and never shrinks. Anyone can add a name to it, so the panel reads it
  in pages (`getEdgeDefinitionCount`) and does not load it whole.
- **Which record the panel is about.** A file's panel opens on the row's winning file record,
  and a folder's on its anchor. Under Everyone that is the one record the crowd is asked
  about, so a person sees, and can vote on, the record that hides or shows the row.

Second step (can be cut from the first build): the "Other versions at this path" list, from
`getFilesAtPath` with a blank list.

### 8.5 Outside servers (Explorer)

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
  open. [Use dweb.link]". The answer is remembered on this device. Whether to add this step now
  is open (section 11). A setting for the person's own gateways is separate work, as James said
  (section 2). `magnet:` has no fetch today.
- **Previewed HTML can also call out today.** The HTML preview frames in `FileBrowser.tsx` (lines
  ~2385 and ~2569) use `sandbox="allow-scripts"` with no content policy, so a page's own scripts
  and images can contact any server. They get the same kind of content policy `PdfJsFrame.tsx`
  already has, which allows no network access. The markdown view already drops images
  (`utils/markdown/schema.ts`), so a `README.md` cannot call out that way.
- The builder checks every other place fetched bytes are shown (images, SVG, audio, video, list
  previews) for the same leak and lists what was found in the PR.

This part needs no contract. It could ship on its own, but James asked for one piece, so it
ships with the rest (section 10).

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
- Tags under Everyone: call `tagVerdict` for the rule and the counter's `votes` for the numbers
  (section 8.9). Do not rebuild rule 8 in TypeScript. When `counted` is false the numbers are
  not ready for that item and tag, and must not be shown as zero.
- A vote is a TAG with a number. The Explorer's Apply and Not apply write +65,535 and −65,535.
  The SDK's tag write already takes a number and writes +1 when the caller gives none (SDK dev's
  report), so votes need no new write path. The two scales count the same in `yes` and `no`;
  only the total and the average differ (section 8.9).
- The counter cuts numbers outside −65,536…65,535 without saying so. The SDK warns or refuses
  before sending one.
- With no lens option, the router and the Explorer now default to today's accounts and then
  everyone (rule 15, open). The SDK's own default list stays the SDK's design.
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
  default chain and a removed `system`), and ADR-0016 and ADR-0039 again for rule 15 (the default
  list now ends in everyone). Their Status lines get the usual one-line note; their bodies are
  not edited.
- **A second new ADR**, "Tag votes are counted on chain": the counter and the resolver's call to
  it (section 8.9), rule 8, and the alternatives in section 6.4. James's instruction is in
  section 2. It supersedes in part:
  - ADR-0041 section 3 ("The kernel does not interpret it") and ADR-0054, where they say the
    kernel takes no notice of a tag's number. The repo's shorthand for that rule is "ADR-0041
    section 4"; section 4 itself (removal is always a revoke) is kept.
  - ADR-0042, where it says a lens's tag below zero is "treated as if not tagged". For the
    lenses' own filter that still holds. With Everyone in the list it now also keeps the crowd
    out (rule 8).
  - The line in `specs/02-Data-Models-and-Schemas.md` that leaves running averages off chain,
    and the "Active vs Effective" lines beside it and in `AGENTS.md`, which say the number is
    read only in `FileBrowser.resolveTagSet`.
- The same ADR says what happens to the counter if the resolvers' upgrade keys are ever burned
  (ADR-0048 section 4). Replacing a faulty counter and raising its version both need a live key.
- One thing it does not change: a tag is active while it is not revoked, whatever its number
  (the "Active TAG" invariant in `AGENTS.md`).
- Both ADRs are written before the code, because the resolver is a kernel contract
  (`docs/agent-workflow.md`).
- `specs/overview.md` (Lenses, Read flow, core contracts), `specs/02-Data-Models-and-Schemas.md`
  (Tags: a tag is a vote; the counter), `specs/03-Onchain-Indexing-Strategy.md` (the resolver's
  call, the counter, the view list), `specs/04-Core-Workflows.md`, `docs/CHAINS.md` (after a
  deploy).
- `docs/FUTURE_WORK.md`: the 2026-06-14 entry is closed with a pointer. Its warning that "empty =
  all is a footgun" still stands at the contract level: code that passes an empty array by mistake
  now gets everyone's data where it used to get a revert. James's ruling accepts that. What limits
  it: rule 11 in the router and Explorer, and `fromEveryone` on every result.

### 8.8 Devnet, Sepolia, and old links

- **What is replaced and what is upgraded.** The router and the file view hold no data and were
  deliberately deployed without proxies (`docs/CHAINS.md`: "stateless, redeployable"). New code
  for them means new addresses; the old ones stay on chain and keep working over the same data.
  The tag resolver (`EdgeResolver`) holds data and sits behind a proxy owned by the Safe. It
  keeps its address and gets new code, which takes a Safe transaction. The vote counter is new
  and gets its own proxy, owned by the Safe (section 8.9). `EFSIndexer` and the schemas are not
  touched.
- **What changes for callers.** The Explorer and the SDK point at the new addresses. A `web3://`
  link carries the router's address, so an old link keeps its old behaviour (blank shows nothing)
  and new links use the new router. Stable link names that survive a router change are ADR-0060
  (proposed, not adopted) and are not part of this work.
- **Shared testing happens on the devnet first.** Before relying on it, check what is deployed
  there: in August it ran its own addresses and not Sepolia's layout, and on 2026-12-03 its
  router and file view were not at the addresses `deployedContracts.ts` lists for it. It needs a
  fresh deploy for this work in any case. The devnet tests behaviour; it charges the older
  prices, so it does not test gas on Sepolia (section 7).
- **A new chain.** On a freshly deployed chain the counter is deployed before the first tag is
  written, and the resolver is given its address when it is first set up. Nearly every tag is
  then counted from its first vote. The exception is an item that had a pin under the same name
  before its first tag (section 8.9), so the catch-up script is run on every chain. The devnet
  is a new chain only after a reset.
- **Sepolia comes last,** once the work is merged. Each step below is a deployment and waits for
  James's own yes:
  1. `yarn readback:sepolia`, to record the state before.
  2. Deploy the vote counter and its proxy from a funded plain account, with the Safe as owner.
     The counter starts closed: it counts nothing and `catchUp` fails until the resolver opens
     it in step 3. So nothing can be marked counted while the resolver is not yet reporting.
  3. The Safe upgrades `EdgeResolver` and, in the same transaction, runs its one-time setup
     call, which stores the counter's address and opens the counter. The Safe transaction
     carries that call's data; the existing upgrade template sends none. From that block on,
     every tag made or removed is reported to the counter.
  4. `yarn deploy:efs-views --network sepolia` from a plain account, for the new view and router.
  5. Run the catch-up for tags that existed before step 3. Anyone can run it, and it can be left
     partly done (section 8.9).
  6. `yarn readback:sepolia` again, then `docs/CHAINS.md`, the `11155111` block of
     `deployedContracts.ts` and `deployments/sepolia/*.json` in one commit
     (`yarn check:deployments`).
- WHITEOUT stays off on Sepolia. Before any real deploy, `push-to-client.js` should stop writing
  into the sibling `client` repo by default (PM's request).
- Old tags need no reset. James's upload script can be run again at any time, but the counts do
  not depend on it.

### 8.9 Vote counter (new contract) and the tag resolver upgrade

Working name `TagVotes`.

**What it keeps.** For every item and tag name (the tag's definition), one storage slot:

- `yes`: how many accounts' current tag on the item has a number of 0 or more;
- `no`: how many have a number below 0;
- `total`: the sum of those numbers, each cut to −65,536…65,535 first;
- whether this item and tag name are **counted** (below).

The slot holds two 64-bit counts and a 96-bit total. The total cannot overflow, because every
number is cut to the range before it is added.

**The cut is silent.** A tag with a number outside −65,536…65,535 is accepted and keeps its
number; only the counter's total uses the cut value. A client that writes tags should warn or
refuse before sending such a number (the SDK will).

**Only the two counts compare across apps.** Apps choose the size of the numbers they write: the
Explorer writes +65,535 or −65,535, and an SDK app that gives no number writes +1. A yes is a
yes either way, so `yes` and `no` mean the same everywhere. The total and the average depend on
which app each voter used, so they are advisory.

**What it answers.** `votes(item, tagDefinition)` → `(counted, yes, no, total)`. One call and one
storage read, however many accounts voted. The share of yes is `yes ÷ (yes + no)` and the average
is `total ÷ (yes + no)`; the reader works both out. The 50% rule is not in the counter. It is in
the view (`tagVerdict`), so the rule can change without touching the counts.

**The resolver reports every change.** `EdgeResolver` gains one call to the counter, in two
places:

- When it accepts a TAG, it passes the item, the definition, the new number, whether this
  account already had a tag there and that tag's number, and whether anything was ever attached
  to this item under this definition before. It already holds all of these.
- When a TAG is removed and it was the account's current one, it passes the item, the definition
  and the number being withdrawn.

| What happened                              | `yes` / `no`                            | `total`      |
| ------------------------------------------ | --------------------------------------- | ------------ |
| An account's first tag on the item         | +1 on the side of its sign              | + number     |
| The account tags again with another number | moves sides only if the sign changed    | − old, + new |
| The account removes its tag                | −1 on its side                          | − number     |
| A tag is removed that was already replaced | nothing (the resolver ignores it today) | nothing      |

PINs are not reported. Only `EdgeResolver` can report. The resolver does not judge a number; it
passes old and new numbers on, and a tag stays active while it is not revoked.

**A failed count fails the tag (a call James can overrule).** The call is a plain call. If the
counter fails, the tag or the removal fails with it, wherever in the hook the call sits. The
other choice is a call that swallows failures. The trade is this:

- _Plain call (drafted):_ the counts always equal a count made from the records. A fault in the
  counter stops every tag and every removal until the Safe replaces its code; the proxy makes
  that possible without touching the resolver again. It also stops any batch that holds a tag:
  an upload's visibility tags, saving a folder's README (its `system` tag is written before the
  file is placed) and the deploy's test tag. Pins on their own are not affected.
- _Swallowed call:_ tagging never stops. A fault makes the counts drift without a sign, and the
  cure is a recount of every item (the version bump below).

The resolver already depends on the indexer in the same way, on both paths. A loud failure on a
test network is found the same day; a silent drift may never be found. The cost is real all the
same: the resolver's own comment says a removal "should never be blocked by a write-shape
check", and a fault in the counter would block one.

An earlier draft gave a gas reason for the plain call: a sender starving the counter's part of a
removal. That reason does not hold. A swallowed call made first gets nearly all the gas, so it
cannot be starved without the rest of the removal running out too (reasoned from the 63/64
rule, not run).

**Proxy and setup.** The counter sits behind its own upgradeable proxy owned by the Safe, the
same pattern as the resolvers (ADR-0048), so its address never changes. `EdgeResolver` is given
that address once and gets no owner and no setter.

- On a fresh chain the address is an argument of the resolver's `initialize`, and the counter is
  deployed before the deploy's first tag.
- On Sepolia it is a one-time setup function (a version-2 initializer, the first in this repo),
  run inside the Safe's upgrade transaction. Sent as a separate transaction it could be called
  first by anyone, who would then control a contract that every tag depends on. So the upgrade
  never goes out without that call, and a test shows the function fails when called again, on
  both paths.
- **The counter starts closed.** Until the resolver's setup opens it, it counts nothing and
  `catchUp` fails. Otherwise someone could mark an item counted before the resolver reports,
  and the tags made in between would be missing from the count for good.
- The resolver's comment that its settings are "never mutated after" `initialize` is updated.

**Old tags: "counted" and catch-up.**

- An item and tag name are **counted from the first vote** when nothing, pin or tag, was ever
  attached to the item under that definition before. The resolver knows this from a flag it
  already keeps (`_hasEdgeDef`). The flag is shared by pins and tags, so a pin under the same
  name makes the pair start not counted, on a new chain too.
- Where there is older history, the pair starts **not counted**. Reports for it are not added,
  `votes` answers `counted = false`, and rule 8 uses the fallback: the tag applies while
  anything live is attached under that name (`hasActiveEdge`). That is any live tag, old or
  new, with any number, and also a pin. So on a pair that is not counted, a "Not apply" vote
  keeps the tag applied; the Explorer offers only Count votes there (section 8.4).
- `catchUp(item, tagDefinition, maxSteps)` counts the old votes. Anyone can call it and the
  caller pays. It walks the item's TAG records in the indexer
  (`getReferencingAttestations(item, TAG schema)`; for an address, `getIncomingAttestations`),
  adds each one that is still its author's current tag for this item and name
  (`getActiveEdgeUID`), saves its place between calls, and marks the pair counted when it
  reaches the end. This is the "anyone pays for a share of the work" pattern of
  `EFSSortOverlay.processItems`.
- `catchUp` on a pair that is already counted does nothing and clears any saved place. This
  matters when a catch-up has begun on a pair with no history and the first vote then arrives:
  the vote makes the pair counted, and the unfinished walk must not add it a second time.
- **Votes that arrive during a catch-up.** A new vote from an account with none on the pair goes
  to the end of the item's list, where the walk will reach it. A changed or removed vote
  restarts that pair's walk, because the walk cannot tell whether it had already counted the old
  one. A pair whose list fits in one call, which is the normal case, is caught up in one
  transaction and cannot be interrupted.
- A script finds every item and tag name with old tags (from the indexer's list of all TAG
  records) and calls `catchUp` for each. It can stop and resume. Each pair becomes ready on its
  own, so there is no single start-up step that could be too big.
- **Reset, or a new counting rule.** The counter has a version number. Raising it in an upgrade
  marks every pair not counted, and each is then counted again from the records by the same
  catch-up. That is how a new version gets its data ready over old tags, in chunks.

**Every TAG is a vote,** whatever its definition. That includes the folder-visibility tags an
upload writes (their definition is a schema UID). In the probe that adds 1.8% to 3.4% to that step
of an upload (section 7). The builder may still leave schema-UID definitions out (section 13).

**What it does not do.** It does not know who voted (the resolver does), keeps nothing per
voter, weighs nobody, and does not stop one person voting from many addresses.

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
- Tags (rule 8): no votes shows; one yes hides; one yes and one no hides; one yes and two no
  shows; a removed vote no longer counts; a lens's yes applies whatever the crowd says; a
  lens's no keeps the crowd out; one lens's yes beats another lens's no; an uncounted tag uses
  the fallback; `tagVerdict` and a listing agree; a list without `everyone` behaves exactly as
  today; a folder row is judged on its anchor and a file row on its file records, never its anchor;
  Everyone's file is not asked on a row a lens supplies; a stranger's tag cannot hide a row a
  lens supplies; a lens's tag below the threshold keeps the crowd out; a busy
  item costs the same one read.
- Vote counter, each row of the table in section 8.9: a first tag, a change on one side, a
  change of side, a removal, a new tag after a removal, and the removal of a tag that was
  already replaced (nothing changes).
- Vote counter, edges: −65,537 and 65,536 are cut to the range; zero is a yes.
- **Recount (the main property):** for generated runs of tags, changes and removals by several
  accounts, the counter's numbers equal a count made from scratch out of the resolver's records,
  after every step.
- Counted and not counted: a first-ever pair starts counted; a pair with older history does not,
  its reports are not added, and after `catchUp` it equals the from-scratch count; a pair that
  had only a pin before its first tag starts not counted.
- Catch-up over several calls: a changed or removed vote in the middle restarts it; a new vote
  in the middle is counted once; the result equals the from-scratch count. Address targets catch
  up from the address's received records. `catchUp` on a counted pair changes nothing, also
  when a first vote arrives in the middle of a catch-up on a pair with no history.
- Only the resolver can report. Anyone can call `catchUp`. A failing counter makes the tag or
  the removal fail.
- Before the resolver opens the counter, `catchUp` fails and nothing is counted. The resolver's
  setup function fails when called a second time, after a fresh deploy and after an upgrade.
- Raising the counter's version marks every pair not counted, and catch-up restores them.
- **The resolver upgrade:** a storage-layout check of the new `EdgeResolver` code against the
  deployed one, and the same upgrade rehearsed on a fork of Sepolia, with pins, tags and
  listings read before and after and found identical. The rehearsal needs new test code: the
  repo's fork is pinned at a block from before EFS was deployed, and the existing upgrade test
  uses local state. It takes a fork of Sepolia at a recent block with the Safe impersonated.
- Gas for a tag and a removal with the counter against the same without it, including the first
  vote on a pair; contract size for `EdgeResolver`.
- The same writes priced on Sepolia's rules before the Sepolia step, by a read-only gas estimate
  or simulation against live Sepolia with the new code placed by a state override. Nothing is
  sent. This is the only reliable way today. A local chain and the devnet charge the older
  prices (section 7), and the v2 PM reports that anvil 1.8.3 accepts `--hardfork amsterdam` but
  still charges the prague prices. So a pass on a local chain or the devnet says nothing about
  gas on Sepolia.
- Every write the Explorer sends in this design is checked against 2^24 gas on Sepolia's prices.
  A vote is one tag and stays far below it (about 4.7M).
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

- Unit tests for the lens state (blank, `everyone`, unreadable, no option), `resolveWinner`, the name order,
  the hooks, an include filter under Everyone, the sidebar's exclude tags, and the fallback on a
  chain whose view has no `everyoneReaderVersion()`.
- The outside-server gate: no request leaves before the click, for a file, a `README.md` and a
  download; no request reaches a gateway before its one-time approval, and the answer is
  remembered; the HTML frame cannot reach the network.
- The voting panel: Apply, Not apply, Remove my vote and a typed number each write what section
  8.4 says; the counts, share and average match the counter; an uncounted tag shows no numbers
  and "Count votes" fixes it.
- The preview on a local chain with three wallets: two place different files at one path, one
  flags a file `nsfw`, its uploader objects (still hidden), the third objects (shown again).
  Screenshots of View everyone, the notice, the mixed list, the Overview, the file details and
  the voting panel.

## 10. Order of work

James asked for one piece, tested and judged as a whole.

1. This design, approved. Then the two new ADRs and the spec changes, before any code.
2. One build on one branch: the vote counter, the resolver change, the library, the view and the
   router, with their tests; then the Explorer (Everyone, the voting panel, outside servers).
   Review can be split into parts, but nothing merges to `main` until the whole thing works on a
   local chain. The local-chain block of `deployedContracts.ts` is regenerated in the same
   commit as the contracts (the pin check requires it).
3. The whole flow on a local chain with three wallets (section 9), with screenshots.
4. The devnet, for James to try.
5. Sepolia when James says, in the order given in section 8.8.
6. SDK slice, designed and built by the v1 SDK dev. It can start once the view's and the
   counter's function signatures are fixed.

PR #69 is closed with a pointer here; its one line (always send the lens option to the router) is
replaced by "resolve the winner first".

## 11. Decisions

**Settled by James** (his words are in section 2): blank means everyone; the word is `everyone`;
the newest file wins; no fixed limits, the caller chooses; the button is "View everyone" and
filters still apply; Everyone applies to every read and acts like a lens; the Overview follows
normal rules; names go ENS, then EFS name, then address; no request to an outside server without
approval; devnet first, Sepolia when ready.

Settled later the same day: votes on tags are counted on chain, as a yes count, a no count and
the total; the counting is a new contract that the tag resolver calls; half or more yes applies
a tag under Everyone; a lens's own tag wins over the crowd; old tags may be reset or ignored
(this design catches them up, so no reset is needed); the counter sits behind a proxy and gets
its data ready in chunks that anyone can pay for; the buttons are Apply and Not apply with the
largest numbers behind them, and an Advanced field for a number; it is built in one piece; a
link with no lens option shows the public view; the kernel rule against reading a tag's number
is superseded; a setting for the person's own gateways is separate work.

**Still open:**

1. **What "public view" means for a link with no lens option.** Today's default accounts first
   and then everyone (drafted, recommended), or everyone only? Under "everyone only" a
   stranger's upload replaces the `system` account's file on every plain link to that path. See
   rule 15 and section 6.5. The Explorer's start state follows the same answer.
2. **IPFS, Arweave and Swarm gateways.** In the Explorer today the gateway is fixed when the site
   is built, and the IPFS and Arweave defaults are public gateways. Drafted, on the PM's
   recommendation: the first time a file needs a gateway, the Explorer names it, says what it
   will see, and asks; the answer is remembered on the device, so it is one click per gateway
   and not one per file. The alternative is to leave gateway loads as they are until the
   separate gateway-settings work.
3. **May the crowd hide what a lens supplies?** Drafted: no. With a list that ends in everyone,
   the crowd's vote is asked only about files and folders that Everyone supplied (rule 8,
   section 6.4). The alternative asks the crowd about everything no lens has voted on. Then one
   tag from any account hides a default account's folder or file from every default visitor
   until it is out-voted. v2's tag design agrees with the draft: there, strangers cannot hide
   what a lens shows (its tag spec, 3.2). The question only arises under "defaults, then
   everyone" in point 1. Under "everyone only" there are no lenses, and the crowd decides
   everywhere.

**Calls made here that James can overrule:**

- A lens that voted no keeps Everyone out for that tag, the same way a lens's file comes before
  Everyone's (rule 8). v2's tag design has the same order: its public tier answers only when
  nobody in the lens has a stance (planning `Reviews/2026-11-25-tag-model-spec.md`, 3.1). The
  two differ among lenses: v2 lets the first lens with a stance decide, and v1 keeps today's
  rule that any lens's yes applies (ADR-0054).
- The crowd rule is fixed at "half or more" in the view. A caller cannot ask for another share
  yet.
- Apply and Not apply write +65,535 and −65,535. Numbers are cut to −65,536…65,535 before they
  enter the total.
- Only the yes and no counts compare across apps. The total and the average depend on the size
  of number each app writes, so they are advisory (section 8.9).
- A failed count fails the tag, so a faulty counter stops tagging, removing a tag, and any batch
  that holds a tag, until the Safe fixes it. The other choice lets counts drift without a sign
  (section 8.9).
- Every TAG is a vote, including the folder-visibility tags an upload writes.
- Old tags are caught up, not reset. Until someone runs the catch-up for an item, any live tag
  of that name on it applies, whatever its number, and the Explorer offers Count votes in place
  of the vote buttons.
- The outside-server work ships with the rest and not ahead of it.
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

## 12. Later: the rest of the "public" mode

James's longer plan is a browsable public view of the whole database with community moderation.
This design now holds its first step: votes are counted on chain, and under Everyone half or
more yes applies a tag (rule 8, section 8.9).

For the record, the PM traced the earlier design work. A count is in the v2 tag design: for each
place and thing, the v2 index keeps its authors and how many of them currently say yes (planning
`Reviews/2026-11-25-tag-model-spec.md`, "Counts"). v2 has no count of "no", no average and no
crowd rule; its discussion leaves "the first, an average, a count of taggers" to the app
(`Reviews/2026-11-25-tag-discussion-round-3.md`). So v1 goes further here than v2 has designed,
and what is learned can feed v2. The numbers' width (−65,536 to 65,535) and "the sign is the
stance, zero is yes" are taken from v2 so the two agree.

What this design does so that the rest can come later without breaking anything:

- `everyone` keeps the meaning given in section 4.
- The 50% rule is in the view and not in the counter. A different rule (a higher share, a
  minimum number of votes, weights) is a new view, or a new counter version behind the same
  address. The tags people have written do not change.
- The counter returns plain numbers. An app that wants its own rule reads them and applies it.
- The counter can be reset and counted again from the tags, in chunks (section 8.9).

Ideas recorded for that work, none decided:

- **One person, many addresses.** Counting per address is the weak point of this first version.
  Weighting votes by a web of trust that starts from the viewer, or by proof-of-personhood
  attestations, is the usual answer.
- **One vote is a majority when nobody else has voted,** which is the usual state. A minimum
  number of votes before the crowd can hide anything, or a trusted voice ahead of the crowd (a
  lens, the EFS defaults, the file's author), would soften that.
- **Let filters pick the winner:** show the newest file that passes the filters. One `spam` vote
  on a vandal's version then brings the previous good one back.
- **Cheap moderation:** a bot can publish its whole label list as one file, or sign labels
  off-chain, and clients subscribe, the way ad-block lists work.
- **An operator blocklist** for whoever hosts an Explorer, for content that is illegal and not
  just unwanted.
- **Names:** a first-come EFS name invites squatting and lookalike characters; icons (ENS avatar,
  EFS picture, generated icon) follow the same order as names.
- Smaller: remember an approved host; a "my gateway" setting; a budget option in links; stable
  link names (ADR-0060); a share other than half chosen by the caller.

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
- The counter's names, its storage layout, how a catch-up's place is stored, and how the
  resolver hands over the old number.
- Whether tags whose definition is a schema UID (folder visibility) are counted, after measuring
  what they add to an upload. If they are counted, `yes + no > 0` is the TAG-only "anyone has
  made this folder visible" answer the kernel lacked (section 8.2, listing details). Leaving
  them out is not free: the resolver checks what a definition is when a tag is made but not
  when one is removed, so the skip belongs in the counter or the view, or it costs one more
  call on every removal.
- How the catch-up script finds the items and tag names with old tags, and how `catchUp` pages
  an address's received records, which have no count reader today.
- A catch-up that survives a changed vote without starting again, if restarts prove a nuisance.
- The deploy and upgrade scripts for the counter and for `EdgeResolver`, following the existing
  Safe upgrade path.

## 14. Limits and risks

- Everyone is unfiltered by lenses. Anyone can make their file the newest at any path with one
  upload. That is the feature; the notice says so, `fromEveryone` lets apps mark it, and filters
  and lenses are the defence.
- **One person with many addresses has many votes.** With a filter on, a few addresses can hide
  any row that Everyone supplies, or out-vote a flag on one. Rows that a lens supplies are out
  of the crowd's reach (rule 8, drafted), and a lens's yes or no on a record comes before the
  crowd. A viewer can also switch the filter off or use a list without `everyone`. This is
  accepted for a first version.
- One flag hides a row that Everyone supplies, under a filter, until two accounts object,
  because half or more applies. Each objection is a full tag write (about 4.7M gas on Sepolia).
- If James chooses the other answer to open point 3, one tag from any account hides a default
  account's folder or file from every default visitor (section 6.4).
- With no lens option, a plain link now serves a stranger's file at any path where the default
  accounts have none, and the router does not filter by tags (rule 15).
- **The tag resolver is upgraded on live Sepolia.** A mistake there touches every pin and tag.
  The guards are the storage-layout check, the rehearsal on a fork, and the readback before and
  after (section 9). It takes a Safe transaction.
- A fault in the counter stops every tag, every tag removal and every batch that holds a tag
  (an upload's visibility tags, saving a README) until the Safe replaces its code (section 8.9).
  Pins on their own are not affected.
- The resolver's one-time setup function is the first of its kind in this repo. If an upgrade
  were ever sent without it, anyone could set the counter's address (section 8.9).
- Every tag costs more gas than today: 1.7% to 3.4% more for a tag and about 9% more for
  removing one, measured in a probe on the older prices (section 7). On Sepolia's prices the
  share for a tag is about the same or smaller, worked out and not measured.
- **A vote is a full tag write, and v1's tag write is heavy.** It costs about 1.0M to 1.3M gas
  on the older prices and about 4.7M on Sepolia today, with or without the counter. A lighter
  way to vote is not part of this work.
- **Uploads on Sepolia cost several times more gas since its price change, and a wallet has not
  been tried.** This is outside this design, but votes and uploads meet the same chain. A
  simulation against live Sepolia (section 7) puts a small on-chain upload into one new folder
  at about 56M gas over eight transactions, and a full 24,000-byte chunk at about 37M. Each
  fits the block. Two of them, the seven-record batch (about 17.0M) and a full chunk, need a gas
  limit above 2^24. The chain allows that, because the 2^24 cap is on execution gas and the rest
  is storage gas, and Sepolia mines such transactions every day (section 7). No v1 code sets or
  cuts a gas limit; the Explorer takes the wallet's estimate. The one thing not known is whether
  MetaMask offers a limit above 2^24 or cuts it. That can be seen without sending anything:
  start a 24,000-byte upload in the Explorer on Sepolia, read the gas limit on the wallet's
  confirmation screen, and reject it. If the wallet cuts the limit, the fix is small: split the
  batch in two and use smaller chunks on chains with these prices. It is held until that check.
- **In Sepolia ETH all of this is close to free today,** because the base fee there sits at its
  floor (about 20 wei). A full re-run of the content upload (90 files) is about 4 billion gas,
  about 0.0000001 ETH at that fee. At a base fee of 1 gwei it would be about 4 ETH.
- **The Sepolia deploys in this work also need a gas limit above 2^24.** Contract code costs
  about 1,570 gas a byte there (37.6M for 24,000 bytes, section 7). The new `EdgeResolver` code
  is about 12.5 KB, and the router and the file view are about 17 KB and 16 KB before this
  work adds to them. That is about 20M to 27M gas for each, worked out and not measured. Each
  deploy is estimated against live Sepolia before it is sent, and the sender must accept that
  gas limit.
- **The devnet does not show Sepolia's gas.** It charges the older prices (section 7). Gas for
  the Sepolia step comes from estimates against live Sepolia (section 9).
- Tags from before the counter are not counted until someone runs the catch-up for that item.
  Until then anything live under that name applies it: any tag, old or new, with any number,
  and also a pin. An item with a very long tag
  list can have its catch-up delayed by someone who keeps changing a vote; each delay costs them
  a transaction.
- The average can be pulled by a few large numbers. It is shown and never decides.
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
