# Decision Log

Informal dated log of small decisions agents made while working. Lighter than ADRs — one or two sentences per entry. Promote to a full ADR if the decision turns out to be durable or controversial.

> **For agents:** add an entry here for any Tier 2 or Tier 3 decision (per `AGENTS.md`) that doesn't merit a full ADR. Newest at top.

> **Format:** `### YYYY-MM-DD — [agent] Short title` followed by 1-3 sentences.

---

### 2026-10-26 — [claude-opus-5.5 · dev] PDF preview is the one unsandboxed render frame (ADR-0069)

James chose this over pdf.js-in-a-sandbox and over dropping inline preview. Chromium never starts its
PDF viewer in a sandboxed iframe (no token re-enables it), so the June sandbox (`61afaee`) blanked every
PDF in the explorer. The PDF frame is now unsandboxed; isolation comes from the browser's viewer, which
runs PDF content outside the app's origin. Two guards: the blob is typed exactly `application/pdf`, and
the preview only renders when the bytes carry a real `%PDF-` header (`looksLikePdf`) and
`navigator.pdfViewerEnabled` is not false. HTML previews stay sandboxed. Formalized as ADR-0069.

### 2026-06-22 — [claude-opus-4.8 · dev] Activated the `data:` inline-mirror transport (ADR-0063)

James greenlit activating `data:`. Seeded `data` as the 12th default `/transports/*` child in the
LIVE bootstrap (`deploy-lib/orchestrate.ts` + `safePlan.ts`) rather than auto-creating it during file
writes. The client treats transport anchors as shared vocabulary UIDs, so it uses `/transports/data`
when the path resolves regardless of who created it; if the anchor is absent, small files fall back to
SSTORE2. See ADR-0063.

### 2026-06-22 — [claude-opus-4.8 · dev] Debug-UI minimal-clicks: layered multiAttest + data: mirror

Batched EFS writes in the debug UI via one `EAS.multiAttest` per DAG layer (new
`lib/efs/submitLayered.ts`, a self-contained port of the SDK's `submitLayeredTier1`); the upload
seam (`lib/efs/uploadOnchainFile.ts`) and its callers (`CreateItemModal`, `OverviewEditorModal`)
now cost ~3–5 attestation popups instead of ~11. User stays attester; plain MetaMask; no contract
change. SSTORE2 chunk deploys are pipelined (fire-all, await receipts in parallel) → N chunks in
~1–2 blocks, not N×12s. Settled fact: EAS v1.3.0 hashes `block.timestamp` into every UID, so UIDs
can't be precomputed — layering is the floor (true 1-sig/file needs Tier-2 7702/app-contract, out
of scope). **ADR-0011/0012 touch:** added a `/transports/data` anchor to the bootstrap seed
(`deploy-lib/orchestrate.ts` + `deploy-lib/safePlan.ts`) so small files (≤4KB) store inline as an RFC-2397 `data:` URI MIRROR (zero
deploys); read path renders `data:` (`utils/efs/transports.ts`); the seam falls back to SSTORE2
where that anchor is absent (self-heals on chains frozen earlier). The canonical web3:// router does
not tier `data:` in ADR-0012 priority, but a file whose selected mirror is `data:` is still
addressable through `web3://<router>/path` (formalized by ADR-0063).

### 2026-06-20 — [codex gpt-5 · dev] Blank Hardhat env values normalize to defaults

Hardhat config now routes optional string env values through `packages/hardhat/env.ts` helpers so blank or whitespace-only `.env` entries behave like unset values, while typed knobs still fail closed: `positiveIntEnvOr` rejects zero/non-decimal fork pins, `oneOfEnvOr` constrains `EFS_DEPLOY_MODE`, and `boolEnv` keeps exact `"true"` semantics. Deliberately kept `__RUNTIME_DEPLOYER_PRIVATE_KEY` on raw `process.env` fallback so a blank runtime deployer key does not silently use the default key. ADR-0037's implementation snippet and operational notes were refreshed in place because the pinning decision did not change.

### 2026-06-20 — [claude-opus-4.8 · dev] Debug-UI gas faucet: HTTP faucet for live Sepolia (configurable)

Added an HTTP drip-faucet hook to the debug UI (auto-drip on connect + a "Get
test ETH" wallet-menu button), backed by the standalone faucet service in
`efs-project/devnet` (`faucet/`). Gated behind `NEXT_PUBLIC_FAUCET_URL` (unset =
off) and scoped to one chain via `NEXT_PUBLIC_FAUCET_CHAIN_ID`, **defaulting to
live Sepolia (11155111)** — the one network with no unlocked account. The fork
chains (Local 31337 and the EFS Devnet 26001993) are funded by `DevnetAutoFund`
from the node's unlocked account (zero infra), which now allowlists both fork
ids, so the HTTP faucet stays off there. The chain is configurable (rather than
a hardcoded `sepolia.id`) so a deployment can retarget it to another real
testnet without a code change. `DevnetAutoFund` left untouched (the fork's
unlocked-account drain is an accepted, separate footgun — see the devnet repo).
Ephemeral surface. No ADR.

### 2026-06-18 — [claude-opus-4.8 · dev] Superseded edges: generic getters are the low-level raw EAS layer (option B)

James's call on the Codex P2 (superseded PINs/TAGs leaking from `showRevoked=false` generic getters). The generic schema-level discovery getters (`getAttestationsBySchema` / `getReferencing*` / `getChildren*` / `getAnchorsBySchema*`) filter EAS-_revocation_ only and do NOT reflect PIN/TAG _supersession_ — by design, because supersession is an EdgeResolver slot-overlay concept, not an EAS/schema one. "Current claims" reads use the EFS semantic layer (active-edge getters / views / router), which already honor it. Chose B (document the layering) over A (a `_isSuperseded` flag across two burned contracts + edit-path gas). Note: a new PIN cannot auto-revoke the old one — EAS revoke is attester-gated, a resolver can't revoke on the attester's behalf — which is why supersession (not EAS-revocation) is the mechanism. Clarified the getter NatSpec + ADR-0051 (Proposed) text; no contract change. Refs: ADR-0051, ADR-0041.

### 2026-06-17 — [claude-opus-4.8 · dev] Two Codex P2 fixes: filtered-pagination window + MirrorResolver foreign-schema guard

Two Etched bug fixes (ABI-stable, no schema-UID change). (1) `EFSIndexer._sliceUIDsFiltered` (the `showRevoked=false` path) now bounds its scan to the physical `[start, start+length)` window, so offset paging (`start += length`) over the raw count can't return duplicates/misses — the prior fill-to-length behavior broke `EFSRouter`'s mirror paging; a filtered page may now be short. (2) `MirrorResolver.onAttest` rejects foreign schemas (`schema != MIRROR_SCHEMA_UID → WrongSchema`), the guard its sibling resolvers already have, so a foreign schema can't emit `MirrorSet` into the event-reconstruction flow. TDD + full suite + fork gate green. Refs: ADR-0009, ADR-0051, ADR-0050.

### 2026-06-17 — [claude-opus-4.8 · dev] Standalone simulate scripts brought to full freeze-set E2E coverage

A multi-agent audit found the standalone `simulate-*` E2E harness insufficient for a safe freeze: REDIRECT had no standalone coverage, and the `web3://` read path / mirror-priority / lens-injection defense were smoke-only. Added `simulate:redirect` (full AliasResolver guard coverage) and `simulate:freeze` (a tripwire asserting the live deploy registers exactly the 9 frozen schemas — UID == golden == registry), strengthened `simulate-transports`/`simulate-file-browser`, reason-checked the `simulate-lists` negatives, and made `simulate:sort` fail-soft (SORT_INFO deferred). Ephemeral (dev tooling); verified on a fresh deploy (275 assertions green). Refs: ADR-0048, ADR-0050, ADR-0051.

### 2026-06-17 — [claude-opus-4.8 · dev] Revoked-filter getters: uniform single required `bool showRevoked` (supersedes the IncludingRevoked-sibling approach)

James pushback on the prior `…IncludingRevoked`-sibling design (the 2026-06-17 hardening entry below): duplicate functions pollute the ABI; the `showRevoked` bool is a clean, useful parameter used across many reads. Resolved: every list-returning read getter now takes a SINGLE REQUIRED trailing `bool showRevoked` — uniform across the 8 referencing/discovery getters AND the older `getChildren*`/`getAnchorsBySchema*` (whose convenience overloads were removed). Key insight: the typed-client `never` breakage came from OVERLOADING (two same-name functions), not from the bool itself — a single function with a required bool works fine in viem/wagmi/scaffold-eth. Solidity has no default parameters, so "defaults to false" isn't expressible at the contract; callers pass `false` explicitly and the EFS SDK/client layer supplies the default (the industry norm — minimal explicit contract ABI + SDK ergonomics, cf. Uniswap/Aave). Removed all 8 `…IncludingRevoked` siblings + the 3 convenience overloads; updated ~40 call sites across contracts (incl. the local IEFSIndexer interfaces in EFSFileView/EFSRouter), tests, and nextjs. Refs: ADR-0051.

### 2026-06-17 — [claude-opus-4.8 · dev] ANCHOR field `schemaUID` → `forSchema` (changes ANCHOR_SCHEMA_UID)

James-approved Etched rename. The ANCHOR field string went from `"string name, bytes32 schemaUID"` to `"string name, bytes32 forSchema"`. Reason: EAS already puts a top-level `.schema` on every attestation (always ANCHOR_SCHEMA_UID for an anchor), so a payload field literally named `schemaUID` shadows it — a permanent silent-bug footgun for SDK/subgraph authors (two same-typed `bytes32` "schemaUID"s on one object). `forSchema` = the schema this anchor is a slot FOR (DATA/PROPERTY/SORT_INFO; 0 = generic folder). This **changes ANCHOR_SCHEMA_UID** (the UID hashes the field string) — done now because it's free pre-freeze and impossible after. Decode is positional so no runtime behavior changes; the pin (deployedContracts.ts) is unaffected (schema UIDs aren't stored there). Updated: schemas.ts, golden vectors, specs/02, SEPOLIA_FREEZE_TABLE, internal comments. Internal storage names (`anchorSchema`, `_anchorSchemaOf`, `_childrenBySchema`) left as-is — already clear and not the shadowing token. Accepted ADRs that reference the old `schemaUID` field name are immutable historical record (not edited). Verified: golden vectors + full suite green.

### 2026-06-17 — [claude-opus-4.8 · dev] Pre-freeze hardening sweep: events, kernel guards, ADR-0051 getters

Acted on the multi-lens CS/systems freeze review. Seven changes, none touching a schema UID:
(1) **Event completeness** (etched mainnet ABI): `TagSet` gained `supersededTagUID` (symmetric with `PinSet.supersededPinUID` — surfaces in-place re-attest replacement); `MirrorCleared` gained indexed `transportDefinition` (symmetric with `MirrorSet`, so a log indexer retires the exact transport slot); `RedirectAttested`/`RedirectRevoked` now index `redirectUID` (the EAS-log join key) instead of the low-cardinality `kind`. (2) `EFSIndexer._indexGlobal` upward walk gained the `MAX_ANCHOR_DEPTH` cap symmetric with `_propagateContains` (defense-in-depth; the permissionless `index()` path). (3) **ADR-0051 follow-up (line 33):** the 8 referencing/discovery getters now exclude revoked **by default**; opt-in full history is a sibling `…IncludingRevoked` view (ADR-0051 §"sibling view"). Behavior change to existing signatures — chose default-filter (vs leaving them raw) so "exclude revoked by default" is a contract guarantee, not a per-caller convention; internal router/fileview callers already self-filtered so they now double-filter harmlessly. Used DISTINCT NAMES rather than a `bool showRevoked` overload because overloaded functions collapse `args` to `never` in viem/wagmi/scaffold-eth (broke 5 nextjs pages on first attempt) and would burden every typed consumer (Vite client, SDK, subgraph) on the permanent ABI — a refinement of James's approved "B" (he approved overloads; switched to the typed-client-safe sibling-view form ADR-0051 also blesses). (4) `EFSRouter` address-container default lens `[caller, segmentAddr]` → `[caller, segmentAddr, system]` (restores the ADR-0053/0039 system tail other flavors get). (5) `EFSFileView.getFilesAtPath` got the `att.data.length > 0` guard its two sibling decode sites already had. Verified by an adversarial review pass (0 bugs) + updated/added tests. Refs: ADR-0051, ADR-0041, ADR-0053, ADR-0009.

### 2026-06-15 — [claude-opus-4.8 · dev] Sanitize the MIRROR uri in the external-body header (extends ADR-0024)

Codex P2 (PR #24): `EFSRouter.request()` interpolated the MIRROR `uri` verbatim into the `message/external-body; … URL="…"` Content-Type, sanitizing only `contentType`. MirrorResolver validates a MIRROR uri's scheme + length (ADR-0023) but not its body, so an attester-controlled uri carrying `"`, control bytes, or `\` could break the URL quoted-string and inject header parameters into every client served through that lens (worsened by this PR widening the off-chain allowlist). Fix: run the uri through the existing `_sanitizeHeaderValue` (strips `"`/`\`/<0x20) before building the header — the same model as ADR-0024. A well-formed URI cannot contain those bytes raw (RFC 3986 percent-encoding), so this only ever degrades a hostile uri to a broken redirect, never an injection. Read-path fix (covers already-stored MIRRORs); no schema/ABI change. Treated as a bug fix within ADR-0024's existing invariant, not a new ADR. Regression test in `EFSRouter.test.ts`.

### 2026-06-10 — [claude-opus-4.8 · dev] Downstream deploy scripts (02/03/05_sort_functions/06) neutralized on CreateX networks (I-3)

Review I-3: 02_fileview/03_router (stateless views), 05_sort_functions (SORT_INFO — deferred), and 06_schema_aliases (alias-anchor seeding) bound to the proxies only by `getContract("Indexer")` + filename order and were untested on the Sepolia path; 06 would also revert on its ANCHOR attestations under `until-freeze-gate` (no schema registered yet). Chose **option (a)**: gate all four behind the existing `legacySuperseded()` guard (matching 01/04/05/09), so wherever CreateX is present (Sepolia/mainnet/pinned fork) they skip and become a **local/devnet-only** concern. The Sepolia deploy surface is the EFS core only — `yarn deploy:efs` runs the `EFSCore` tag, which never invokes them; the guard is defense-in-depth for a plain `yarn deploy --network sepolia`. The stateless views (Router/FileView/ListReader) are redeployed separately post-freeze, outside the ceremony. DEPLOYMENT.md §5 updated to reflect the narrowed Sepolia surface.

### 2026-06-10 — [claude-opus-4.8 · dev] Canonical anchor-name encoding = NFC + percent-encode (uppercase hex)

Defined the canonical on-chain encoding for anchor `name` (ADR-0048, supersedes ADR-0025's reject-only rule), landing pre-freeze so it fixes the Schelling-point form of every folder/file name. Client encodes `NFC(human name)` then percent-encodes the reserved byte set (`%XX`, UPPERCASE hex); reserved set = C0 controls + DEL + space + `%` + `" # & / : = ? @ [ \ ] ^ \` { | }`. `EFSIndexer.\_isValidAnchorName`(single byte-pass) now enforces the byte-level canonical form: accepts unreserved bytes + high-bit UTF-8 + canonical`%XX` escapes; rejects bare reserved bytes, malformed/truncated escapes (`%`, `%2`, `%ZZ`), and lowercase-hex escapes (`%2f`) so each byte has exactly one encoding. NFC is **client-enforced** — too large for Solidity, so the resolver validates only percent-encoding/hex-case, not normalization. The `""`/`.`/`..`rejections from ADR-0025 are preserved.`"Q&A: Episode 5"`→`Q%26A%3A%20Episode%205`. Logic-only change (ANCHOR field string `"string name, bytes32 schemaUID"` unchanged); safe behind the EFSIndexer proxy. No seed/test re-encoding was needed — all existing anchor names (`docs`, `readme.txt`, persona names are PROPERTY _values_ not anchor names) are reserved-char-free.

### 2026-06-10 — [claude-opus-4.8 · dev] EFSIndexer → upgradeable (initializer + ERC-7201); `DEPLOYER()` kept as `owner()` alias; deploy script transitional

Refactored EFSIndexer onto `EFSUpgradeableResolver` + `OwnableUpgradeable` (ADR-0048). The schema-UID immutables migrated into ERC-7201 namespaced storage (`efs.indexer.config`, slot `0x8236…8900`) set in a guarded `initialize(anchor, property, data, owner_)`; the public getter NAMES (`ANCHOR_SCHEMA_UID()` etc.) are preserved as `view` functions over the struct. `wireContracts()`/`setSortsAnchor()` swapped from `DEPLOYER`-gating to `onlyOwner` (one-shot guards kept). Two Tier-2/3 calls: (1) the former `address public immutable DEPLOYER` getter is consumed by `EFSRouter` (default-lens fallback) and the nextjs explorer — rather than break that ABI, `DEPLOYER()` is kept as a thin `owner()`-backed alias; the router/explorer are untouched (their refactor is a later task). (2) `deploy/01_indexer.ts` was made transitional, not Phase-D-complete: it now deploys the EFSIndexer impl + a `TestERC1967Proxy` at the resolver-predicted nonce and `initialize()`s it, with an AGENT-NOTE that Phase D replaces this with CREATE3 + register-last. Downstream deploy scripts (02–09) still `getContract("Indexer")` expecting the EFSIndexer ABI but "Indexer" is now the proxy artifact — a full `hardhat deploy` chain would break at runtime; no test exercises the deploy scripts (all tests deploy directly via ethers factories, zero `deployments.fixture()` usage), so the suite stays green (369 passing). Flagging for Phase-D resequencing. Storage-layout verified: existing mappings keep slots 0–31 byte-identical (immutables occupied no slots; OZ 5 Ownable/Initializable are ERC-7201-namespaced). Tests deploy behind a proxy via `test/helpers/deployIndexerProxy.ts`.

### 2026-06-10 — [claude-opus-4.8 · dev] EFSUpgradeableResolver base: manual ERC1967 proxy in tests; `getEAS()` added to base; plugin wiring deferred

Added the shared `EFSUpgradeableResolver` base (Initializable + impl-lock). Two spec assumptions didn't hold against the installed toolchain, resolved as follows (Tier 2 flags): (1) `@openzeppelin/hardhat-upgrades@4.0.1` is pinned but targets Hardhat 3 — it can't load under this repo's Hardhat 2.22 (`hardhat-ethers@3`) and crashes config load, so I did NOT wire `import "@openzeppelin/hardhat-upgrades"` into `hardhat.config.ts` (would break compile + the whole suite). The HH2-compatible line is `@openzeppelin/hardhat-upgrades@^3`; a human should re-pin before the `upgrades` namespace can be used by later tasks. Tests use the spec-sanctioned manual `ERC1967Proxy` path instead (no plugin dependency). (2) The installed EAS `SchemaResolver` exposes `_eas` only as `internal immutable` — there is no public `getEAS()`. Since the base NatSpec + deploy/verify gate require `getEAS() == expectedEAS`, I added a one-line `getEAS()` external view to the base (immutable read, no proxy storage). Subclass EFS state still belongs in each resolver's ERC-7201 `initialize()`.

### 2026-06-10 — [claude-opus-4.8 · dev] DATA-reshape ripple: views/tests/scripts/debug-UI fixed; `getCanonicalData` deprecated no-op

Fixed the ADR-0049 DATA-empty fallout (commit `1eb8a64`): EFSIndexer test/script/debug-UI consumers now use the 4-arg constructor and mint empty DATA (`"0x"`); `EFSFileView` stops decoding DATA fields and `getCanonicalData` is a `pure` no-op returning `bytes32(0)` (the `FileSystemItem.contentHash` view field is kept but always `0`, ABI stable for the transition). Dropped all `dataByContentKey`/content-dedup assertions — dedup is now property-index + REDIRECT (ADR-0050) future work. Note: `deploy/01_indexer.ts` has a _pre-existing_ tsc error (`Property 'noResolver' does not exist`) from the prior reshape commit, untouched here; `hardhat compile`/`test` and `next:check-types` are all green regardless.

- 2026-06-10 (markdown-for-items, client): Overview README selection lists a container's children via dataSchemaUID and picks the first lens whose listing contains an exact-name `README.md` (anchors are case-sensitive, so the match is exact). The `system` tag that hides such files is a normal DATA-targeted TAG handled by FileBrowser's existing nsfw-style tag-filter machinery — not a separate anchor-targeted query. (Supersedes an earlier note on this branch that described a distinct anchorSchemaUID system-tag query; that bespoke path was dropped before the PR.)

### 2026-05-31 — [claude-opus-4.6 · dev] LIST_ENTRY → pure identity; order + label as PROPERTYs (ADR-0046)

Resolves the OPEN free-text question below. Rather than add a `string` label field to LIST*ENTRY, we **removed `int256 weight`** from the schema entirely (LIST_ENTRY is now `bytes32 listUID, bytes32 target` — pure membership). Order \_and* free-text label became PIN-bound (cardinality-1) PROPERTYs on the **stable entry UID** (`"weight"` = decimal-string rank, `"name"` = arbitrary-length label). One move fixes both open issues: reorder/edit re-PIN a PROPERTY in O(1) without churning the entry UID (so labels survive — the §7 orphan footgun is gone), and the 31-byte free-text cap disappears (label is a `string` PROPERTY; ANY-mode `target` is now `keccak(text)`). Sorting is client-side over the order PROPERTY; the on-chain SortOverlay was rejected because it can't source list entries without coupling the kernel to list semantics (a hardened invariant). Adversarially reviewed (PROCEED-WITH-CHANGES; the cheaper per-list ordering-vector alternative is recorded + rejected in the ADR). Validated on the deployed stack: Lists 56/56, simulate 42/42, client typecheck + unit 23/23, property round-trip 10/10 (80-byte label, lens isolation, reorder/edit keep UID). Full ADR: **ADR-0046**.

### 2026-05-30 — [claude-opus-4.8 · dev] Lists corrected to ADR-0044 (placed like files) + on-chain lens index

The earlier "lists in folder" work diverged from ADR-0044 §1 (it placed a list via `LIST.refUID = folder` + a stateful `ListResolver` parent index, and added a non-ADR `string name` field to the LIST schema). Reverted to the ADR design and corrected in the client: **a list is placed exactly like a file** — `ANCHOR(anchorType=LIST_SCHEMA_UID) + LIST(free-floating config) + PIN(definition=anchor, refUID=LIST)`. It surfaces through the existing `getDirectoryPageBySchemaAndAddressList(parent, LIST_SCHEMA_UID, …)`, opens by resolving `EdgeResolver.getActivePinTarget(anchor, attester, LIST_SCHEMA_UID)`, and **deletes by revoking the placement PIN** (anchor + LIST stay, like a file's DATA). The list's name is the anchor name. No new contract code was needed — `EdgeResolver` already supports `PIN → LIST` (a code-review subagent confirmed the placement model is sound).

**Editions/lenses are on-chain, not logs.** Each contributor (entry-attester) is an "edition" of a list. Discovery was briefly done via `ListEntryAttested` getLogs, but logs aren't consensus state and smart contracts can't read them — so `ListEntryResolver` now keeps an append-only per-list attester index (`_listAttesters`, ADR-0009) exposed as **paginated** `getListAttesters(listUID, start, len)` + `getListAttesterCount`. This un-defers ADR-0044's "on-chain reverse-lookup index" (DEFERRED list). Pagination was locked in before the mainnet freeze (ADR-0044 §8) because an unbounded `address[]` return is O(N²) on memory and can OOG an `eth_call`; active lenses = those with `getLength > 0`. The UI's edition picker reads this view and defaults to the curator's edition; you edit only your own. Changing `ListEntryResolver` storage shifts the `LIST_ENTRY` schema UID (ADR-0044 §8) — free pre-launch.

**RESOLVED 2026-05-31 by ADR-0046** (see entry above): the limit was lifted not via a `string` field but by removing `weight` from the schema and moving order _and_ label to PROPERTYs on the stable entry UID. Browser-verified end-to-end (pre-ADR-0046): create/open/add/reorder/**delete**/editions across two contributors. See `docs/superpowers/plans/2026-05-30-lists-adr0044-correction.md`.

### 2026-05-30 — [claude-opus-4.8 · dev] Client unit tests use Node's built-in `node:test` runner (no new dep)

`packages/nextjs` had no test runner. Rather than add Vitest/Jest (a Tier-2 dependency decision), client unit tests use Node 24's built-in `node:test` + `node:assert` with native TypeScript type-stripping — zero new dependencies. Run via `yarn workspace @se-2/nextjs test` (`node --test "utils/**/*.test.ts"`). Pure, logic-heavy helpers are extracted into testable modules (first one: `utils/efs/listEncoding.ts`, covering the list-item packing and reorder weight math where the round-17 review found two data-loss bugs). Test files import siblings with an explicit `.ts` extension; `tsconfig` gained `allowImportingTsExtensions: true` (safe under `noEmit`) so `next:check-types` still type-checks them. This is a client-side convention only — contract tests stay on hardhat+mocha+chai. If a future need arises for React component/DOM tests (jsdom, Testing Library), revisit whether to adopt Vitest then.

### 2026-05-29 — [claude-opus-4.8 · dev] ANY-mode list items pack UTF-8 text directly into the entry `target` (not keccak)

**Superseded 2026-05-31 by ADR-0046:** the bytes32-packing (and its 31-byte cap) is gone. ANY-mode `target` is now `keccak(text)` and the human-readable text is an arbitrary-length `name` PROPERTY on the entry UID, so it is still fully on-chain and cross-device — without the length cap. The production client (`efs-project/client`) must read the label from the `name` PROPERTY, not by unpacking `target`. Original entry kept below for history.

ADR-0044 §2 suggested intrinsic/ANY-mode list items use a member key of `keccak256(abi.encode("efs-list-intrinsic", payload))`. That convention stores only a hash on-chain — the human-readable text ("Milk") lives nowhere on-chain, so a grocery/todo list rendered on another device or wallet shows opaque hashes. We instead encode ANY-mode items by **packing the UTF-8 bytes of the item text directly into the bytes32 `target`, right-padded (Solidity bytes32-string idiom), capped at 31 bytes.** The text is then fully on-chain, cross-device, and reversible for display; dedup still works (identity key = the text bytes, so duplicates collide exactly). This is a **client-convention choice only** — the `ListEntryResolver` enforces just `target != 0` for ANY mode, so no schema/resolver change was needed and ADR-0044 is not superseded (the keccak form was a suggestion, not an enforced invariant). Tradeoff: items > 31 bytes are rejected at the UI; longer labels would use the ADR-0044 §7 PROPERTY-on-entry pattern (deferred). The production client (`efs-project/client`) must use this same packing to read entries this repo writes. Implemented in `packages/nextjs/components/explorer/ListPreviewPane.tsx` (`packText`/`unpackText`). Ordering uses the entry `int256 weight` as an on-chain rank (spaced by 1e6; drag-reorder = revoke + re-attest the moved item with a midpoint weight — a real transaction, surfaced in the background-ops drawer). Architect + code-review subagents consulted; reorder neighbor-index off-by-one and two missing re-entrancy (`busy`) guards were caught and fixed pre-commit.

### 2026-04-23 — [claude-sonnet-4.6 · dev] Pre-mainnet architectural conversations recorded in LAUNCH_CHECKLIST

PR #10 (PIN/TAG schema split) deferred three Tier-1 architectural conversations as out-of-scope: (1) DATA schema deprecation, (2) kernel layer-2/layer-3 split, (3) layer-3 audit of `_containsAttestations` and similar storage maps for file-system bleed. Originally only recorded in the local plan file (`~/.claude/plans/`), which is ephemeral. Promoted to a new "Pre-Mainnet Architectural Conversations" section in `docs/LAUNCH_CHECKLIST.md` so they survive session boundaries and are visible to any agent doing pre-mainnet work. Each item carries a "default if not addressed" disposition so the checklist isn't blocking — but each genuinely deserves its own session before ADR-0030 freezes EFSIndexer's interface.

### 2026-04-23 — [claude-sonnet-4.6 · dev] Review-squad pattern shipped alongside ADR-0041

PR #10 bundled the multi-agent review-squad pattern (10 reviewer personas in `docs/review/personas/`, the orchestrator at `docs/review/review-squad.md`, the review-thread response loop in `docs/agent-workflow.md`, kernel-style commit trailers including `Reviewed-by:` / `Suggested-by:` / `Tested-by:` / `Permanence-tier:`, and the per-comment `[model · role]` speaker prefix convention) with the schema-split work that motivated it. The bundling was intentional — the process was being designed in real time by being used on the PR — but it under-sold what landed. Discoverability is handled by the existing `## PR review quick start` section in `AGENTS.md` pointing at `docs/review/review-squad.md`; this entry exists so future agents grepping for "where did the review squad come from?" find a pointer. A formal ADR for the review squad is Tier 3 backlog — nice-to-have, not required.

### 2026-04-22 — [claude-sonnet-4.6 · dev] PIN/TAG schema split resolves ADR-0035 PROPERTY-singleton flaw

Closed `docs/QUESTIONS.md` Tier-2 entry "ADR-0035 PROPERTY singleton claim does not hold." Resolution: ADR-0041 (Etched) supersedes ADR-0035 with two sibling schemas — PIN (cardinality 1) and TAG (cardinality N with `int256 weight`). PROPERTY value binding becomes a PIN under the key anchor; the new schema-aware `_edgeHash(attester, targetID, definition, schema)` and per-slot `_activeBySlot` storage give PROPERTY rebinds genuine O(1) supersede semantics on-chain — no more newest-by-time read-side workaround. Removal is `eas.revoke()` only (no `applies=false`). Cardinality lives in the schema UID, the only permanent globally-coordinated coordination point in EFS. Touches all six existing data-model ADRs by reframing TAG-the-singleton as PIN; out-of-scope items (DATA deprecation, kernel layer-2/layer-3 split, layer-3 audit of `containsAttestations`) recorded in the plan and `specs/01-System-Architecture.md` working sketch.

### 2026-04-21 — [claude] Commit / PR / agent-attribution conventions

Adopted GitHub-native multi-agent conventions: area-prefix + imperative commit subjects (not strict Conventional Commits — matches OpenZeppelin/Uniswap/Go house style); sentence-case kernel trailers (`Co-authored-by:`, `Reviewed-by:`, `Suggested-by:`, `Tested-by:`) plus an invented `Permanence-tier:`; PR template with required Permanence tier + Specs/ADRs fields; GitHub-native Review via `gh pr review` with GraphQL `resolveReviewThread` for thread resolution; per-comment speaker prefix `[model · role]` for attribution hygiene. AI-disclosure norm follows Foundry/TypeScript (2024) lifted to per-comment granularity. Logged in `docs/agent-workflow.md` § Commits, PRs, and agent attribution; template at `.github/PULL_REQUEST_TEMPLATE.md`. Historical commits keep existing `Co-Authored-By:` title case — the sentence-case fix is prospective only.

### 2026-04-20 — [claude] `yarn preview` now group-kills its children on shutdown

Problem: every `yarn preview` cycle was leaking a `hardhat node` process. User accumulated 7 stale forks over a day, enough to spin the fans visibly. Root cause: `scripts/claude-preview-launch.mjs` spawned `yarn hardhat:fork` and `yarn workspace @se-2/nextjs dev`, then on SIGINT/SIGTERM called `child.kill()` on the top-level yarn. Yarn doesn't forward signals to its descendants, so the outer yarn exited but left `hardhat node` (two `yarn` layers deeper) reparented to launchd and running forever.

Fix: spawn both children with `detached: true` (new process-group leader) and swap `child.kill()` for `process.kill(-child.pid, signal)` to signal the whole group. One transparent knock-on: detached children aren't in the terminal's foreground group anymore, so they don't receive Ctrl+C directly — but the launcher's SIGINT handler already fans signals out via `killTree`, and neither child reads stdin, so the end-to-end behavior is unchanged for the user.

---

### 2026-04-20 — [claude] Removed `web3protocol` preview path in `FileBrowser.tsx`

On devnet (app hosted at `*.nip.io` / eth.limo origin), clicking a file preview triggered Chrome's **Local Network Access** permission prompt ("Access other apps and services on this device — Block / Allow"). Root cause: `FileBrowser.fetchFileContent` dynamically imported `web3protocol`, which bundles WASM, constructs its own `Client` with an RPC URL from `NEXT_PUBLIC_HARDHAT_RPC_URL`, and fetches outside wagmi's configured transport. That out-of-band fetcher crosses the public→private-IP boundary on first preview click and trips LNA, which users read as malware and bounce from.

Fix: deleted the web3protocol attempt entirely; the direct `publicClient.readContract` + gateway path was already the fallback and covers both on-chain SSTORE2 chunks (via `web3-next-chunk` pagination) and `message/external-body` delegation for IPFS/Arweave/HTTPS mirrors. The web3protocol branch also collapsed duplicate Content-Type headers (breaking external-body detection) and fell through on empty bodies anyway — strictly extra surface area. If a "native transport helper" (opt-in local IPFS node, etc.) is added later, it must be an explicit user toggle, never automatic from a preview click. Package `web3protocol` left in `package.json` for now; tree-shakeable and can be removed in a cleanup pass.

---

### 2026-04-19 — [claude] Folder child-count renders as "Folder" in lens mode

In `FileBrowser.tsx` the folder row previously rendered `{childCount} items` using `indexer.getChildrenCount(uid)`, which is an append-only kernel count over all permanent anchors and never decreases when placements are revoked. In lens-scoped mode the count is always visually wrong after any delete. Replaced with the literal string `"Folder"` when `useLensesQuery` is true; the raw count still shows in non-lens mode where it matches what's visible. An accurate lens-filtered count would require either a second indexer query per row or a new `_activeByAAS`-counting view — deferred to FUTURE_WORK.

---

### 2026-04-16 — [claude] dev-process branch initial structure

Created `dev-process` branch from main with: lean `AGENTS.md` as canonical entrypoint, `CLAUDE.md` as one-line pointer to AGENTS.md, `docs/agent-workflow.md` for escalation tiers and workflow rules, 32 ADRs (29 from dev's notes + 3 architectural retroactive), `docs/QUESTIONS.md`, `docs/FUTURE_WORK.md`, `docs/LAUNCH_CHECKLIST.md`, `docs/decisions.md`. Tier 2 is the default escalation tier per the human's guidance. ADRs follow the immutable-once-accepted convention; supersession is the only way to evolve them. Architecture lives in `specs/` — agent-facing docs point to specs rather than duplicating.

---

## Older entries

### 2026-04-16 — [claude] Production EFS Client repo URL recorded

The production EFS Client (Vite/Lit) lives at https://github.com/efs-project/client. Recorded inline in `AGENTS.md`. Resolves the Tier 2 question on production client discoverability. Actual review of the client's code is still deferred to a dedicated session per `docs/LAUNCH_CHECKLIST.md`.

2026-04-22: Pin invariant requires fresh fork + cleared `deployments/localhost/` cache. The hardhat deployer account (`0xf39Fd6e51...`) has 47,236 prior Sepolia transactions at the pinned block — deterministic, but only when the fork truly starts fresh. `pkill -f "hardhat node"` does NOT kill the running node (wrong pattern); use `kill <pid>` or `lsof -i :8545` to find the PID. Running `yarn deploy` on an already-used node advances nonces → different addresses → pin breaks. CI/devnet should always use a fresh node per deploy run. [claude-sonnet-4.6]

- 2026-05-05: Renamed "editions" feature to "lenses." See ADR-0043. Pre-launch clean break, no URL aliases. Each trusted attester is a lens; the ordered list is your lenses. Includes one-time in-place terminology refresh of accepted ADRs (substance preserved).

- 2026-06-21: Debug-UI default network keys off the build type (NODE_ENV), not an always-hardhat default. `next dev` (development) → hardhat (paired with the local `yarn preview` fork); `next build` static SPA (production) → Sepolia (a deployed SPA has no local node, and the live chain works with the shared scaffold Alchemy key — no dedicated RPC required). `NEXT_PUBLIC_TARGET_CHAIN` remains an explicit override except for the 2026-06-24 Devnet production guard below. Supersedes the prior "unset → hardhat" default, whose premise (the only production build was the VPS hardhat-fork export) no longer holds now that the public SPA targets Sepolia. Also: the explorer's "Loading System..." gate now shows an unreachable-network message + switch hint after a 12s grace period instead of hanging indefinitely. [claude-opus-4.8]

- 2026-06-24: Public static exports stay Sepolia-first even if an old publish env still sets `NEXT_PUBLIC_TARGET_CHAIN=devnet`; production Devnet-first builds must also set `NEXT_PUBLIC_ALLOW_DEVNET_DEFAULT=true`. The network preference key moved from `efs.targetNetworkId` to `efs.targetNetworkPreference.v2`, and legacy `efs.targetNetworkId=26001993` is ignored on startup so the bad Devnet-first public build does not pin existing browsers to Devnet. Explicit current selections still persist. [codex-gpt-5]

- 2026-10-27: specs/09 pins two readings the reference algorithm already implied (issues #45/#46, surfaced by the SDK's conformant reader). (1) The lowest-UID tie-break picks from ALL of the winning attester's active redirects, any kind, before deciding followability — so an inert record can win selection and end the walk (§5, vector 13). (2) `D_MAX` bounds one follower walk; path descent after a symlink re-enters the follower with a fresh budget, total work ≤ segments × `D_MAX` (§3, vector 14). Both match the §8 pseudocode and the SDK on main. specs/02 also gains the over-escape reject rule `EFSIndexer._isValidAnchorName` already enforced, and the note that NFC applies to the decoded name.

- 2026-10-27: web3:// is EFS's on-chain transport (issue #34 item 4). The reference web3:// client (`web3protocol-js`, used by w3link and evm-browser) does not follow the router's `message/external-body` redirects, so files served from an ipfs:// / ar:// / https:// mirror render empty there. We document the limitation (specs/overview.md read flow) rather than chase redirect support that client will not honor: a file that must open in any web3:// client needs a `web3://` or `data:` mirror; off-chain mirrors are followed by EFS-aware clients (SDK, explorer). The router keeps emitting the redirect, which is correct ERC-5219 and what EFS clients use.

- 2026-12-01: For v1, every external mirror the Explorer fetches over HTTP (https, ipfs, ar, Swarm gateways) is checked against the winning lens author's own `contentHash` before it is shown. The Explorer re-derives the router's winner and requires the mirror among that author's active mirrors in the router's newest-500 window, so a foreign attester's mirror or hash is never used. Match → previewed through the normal path for its type, badged Verified (which proves origin, not safety); mismatch → not shown. No or unreadable claim → https/ipfs/ar preview as before, badged Unverified (the 67 curated Sepolia files carry legacy bare `0x` claims, so failing closed would break them). Swarm, with no legacy data, is stricter: no claim → never previewed, only an explicit "Download without checking" save; unreadable claim → nothing fetched (as the SDK's `malformed-claim`). `bzz://` writes are allowed only as a public root and only where `/transports/swarm` exists; any written URI with a 128-hex key-shaped token or hidden/quote characters is refused. `size` is not compared (a matching hash fixes the length). The WHITEOUT terminal isn't repeated client-side (the router already 404s a whited path; not deployed on Sepolia). The gateway is a build-time Bee API origin with no default; plain http only for localhost behind an explicit opt-in. No chain anchor, upload flow or v2 policy is implied.
