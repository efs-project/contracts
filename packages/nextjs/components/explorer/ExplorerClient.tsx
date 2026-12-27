"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { getAddress, isAddress } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { ContainerInfoPanel } from "~~/components/explorer/ContainerInfoPanel";
import { FileActionsBar } from "~~/components/explorer/FileActionsBar";
import { DrawerTagFilterState, FileBrowser } from "~~/components/explorer/FileBrowser";
import { OverviewPane } from "~~/components/explorer/OverviewPane";
import { PathBar } from "~~/components/explorer/PathBar";
import { RouteChainNotice } from "~~/components/explorer/RouteChainNotice";
import { TagFilterDrawer } from "~~/components/explorer/TagFilterDrawer";
import { TopicTree, type TreeRefresh } from "~~/components/explorer/TopicTree";
import type { PathItem } from "~~/components/explorer/types";
import { useContainerName } from "~~/hooks/efs/useContainerName";
import { useHashRoute } from "~~/hooks/efs/useHashRoute";
import { useRouteChain } from "~~/hooks/efs/useRouteChain";
import { useDeployedContractInfo, useScaffoldReadContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import {
  ClassifiedContainer,
  EFS_CONTENT_LENS,
  buildRouterPathNames,
  canAttachChildAnchor,
  childAnchorParent,
  classifyTopLevelSegment,
  defaultLensesForContainer,
} from "~~/utils/efs/containers";
import { customNetworkFor } from "~~/utils/efs/customNetworks";
import { classifyPathChange } from "~~/utils/efs/explorerPath";
import { clearFetchFileContentCache } from "~~/utils/efs/fetchFileContent";
import { formatHashRoute, pushHashRoute, replaceHashRoute } from "~~/utils/efs/hashRoute";
import { inferNetworkFlavor, networkLabel } from "~~/utils/scaffold-eth";
import { contracts } from "~~/utils/scaffold-eth/contract";

export default function ExplorerClient() {
  const [currentPath, setCurrentPath] = useState<PathItem[]>([]);
  const [currentAnchorUID, setCurrentAnchorUID] = useState<string | null>(null);
  // The file (anchor UID + on-chain name) when the URL's last segment is a
  // DATA-schema FILE leaf (e.g. /explorer/docs/readme.txt). The file is never
  // the current anchor: the PARENT folder is, and FileBrowser opens this file in
  // its side preview. Keeping file anchors out of `currentAnchorUID` is also what
  // keeps the Overview editor and the Add actions from writing "inside" a file
  // (the ancestor walk would tag the file anchor as a visible folder — Codex P2).
  const [urlFile, setUrlFile] = useState<{ uid: string; name: string } | null>(null);
  // The last committed full resolution: its inputs, folder URL segments and
  // folder UID. URL changes that only add/drop a trailing file segment (select,
  // close, back/forward) reuse it instead of re-walking the path — see
  // `classifyPathChange`. Cleared whenever a full resolution starts or fails.
  const resolvedFolderRef = useRef<{ inputs: unknown[]; segments: string[]; folderUID: `0x${string}` } | null>(null);
  // Bumped on every popstate (back/forward, and in Chromium also the explorer's
  // own fragment pushes, which costs at most a fast-path re-check). A file click sets `urlFile` with its URL write;
  // if Back follows before React commits that write, both history transitions
  // land in one batch and the route never changes — so the resolution effect
  // must re-run on popstate itself to replace the click's `urlFile`.
  const [historyPops, setHistoryPops] = useState(0);
  const [currentContainer, setCurrentContainer] = useState<ClassifiedContainer | null>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);

  // If the system schema reads don't arrive within a grace period, the active chain's RPC is
  // unreachable (e.g. defaulted to hardhat with no local node, or a dead Sepolia RPC). Show a
  // clear message + switch hint instead of an indefinite "Loading System...". Reset on chain switch.
  const [systemReadTimedOut, setSystemReadTimedOut] = useState(false);

  const [resolvedLensAddresses, setResolvedLensAddresses] = useState<string[]>([]);
  const [isResolvingLenses, setIsResolvingLenses] = useState(false);

  const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);
  const [drawerTagFilters, setDrawerTagFilters] = useState<Record<string, DrawerTagFilterState>>({
    nsfw: "exclude",
    system: "exclude",
  });

  const [sortRefreshKey, setSortRefreshKey] = useState(0);
  // Bumped after the Overview editor saves; flows into useItemOverview (via
  // OverviewPane's refreshKey) to force the pane to re-resolve the README.
  const [overviewRefreshKey, setOverviewRefreshKey] = useState(0);
  // Bumped when out-of-FileBrowser mutations add items to the current directory
  // (file upload, folder create). `CreateItemModal` lives under FileActionsBar,
  // not FileBrowser, so it can't call FileBrowser's internal `refetch*` hooks
  // directly. Delete is in-component and uses those directly; this key is the
  // parallel escape hatch for create. Without it, users had to hard-refresh to
  // see a newly-created file/folder appear.
  const [directoryRefreshKey, setDirectoryRefreshKey] = useState(0);
  // Set when a folder is created or deleted, so the sidebar tree re-reads the
  // folder it was made in. In lens mode the tree's read doesn't watch blocks,
  // and directoryRefreshKey only reaches FileBrowser. The callbacks below name
  // the folder from their own render (FileActionsBar and FileBrowser remount
  // per folder), so a change that lands after the user moved on still
  // refreshes the right node.
  const [treeRefresh, setTreeRefresh] = useState<TreeRefresh>({ key: 0, folderUID: null });
  const refreshTreeFolder = (folderUID: string | null) => setTreeRefresh(r => ({ key: r.key + 1, folderUID }));
  // Bumped by an Overview save to re-resolve the exclude tag DEFS (the save may
  // create /tags/system on the fly). Separate from directoryRefreshKey so the
  // exclude resolver re-runs (holding the directory) WITHOUT the parent-driven
  // refetch racing an unfiltered read. See onOverviewSaved + FileBrowser.
  const [excludeRefreshKey, setExcludeRefreshKey] = useState(0);
  const [reverseOrder, setReverseOrder] = useState(false);
  const [autoProcessKey, setAutoProcessKey] = useState(0);
  const [autoProcessSortUIDs, setAutoProcessSortUIDs] = useState<string[]>([]);

  // Info band — externally controlled by PathBar's ItemButton.
  const [isInfoOpen, setIsInfoOpen] = useState(false);
  // Sidebar — below `lg` it renders as an overlay, toggled via PathBar button.
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  // The explorer's location is the URL fragment (`#<chain>/<path>?<options>`,
  // utils/efs/hashRoute.ts): every static host serves this one page for every
  // explorer link, and the app reads the route itself.
  const route = useHashRoute();
  // `#sep/…`: the link's chain, for this view only (utils/efs/routeChain.ts).
  const routeChain = useRouteChain(route?.chain ?? "");
  const pathSegments = useMemo(() => route?.segments ?? [], [route]);
  const searchParams = useMemo(() => route?.params ?? new URLSearchParams(), [route]);
  // Identity of the path (not the options): what the resolution effect keys on.
  const pathKey = JSON.stringify(pathSegments);

  const sortParam = searchParams.get("sort");
  const activeSortInfoUID = sortParam || null;
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  // Mainnet client for ENS resolution only. `targetNetworks` in
  // `scaffold.config.ts` is `[hardhat]`, so the active `publicClient` above is
  // hardhat and has no ENS registry — `getEnsAddress` / `getEnsName` against
  // it throws and the catch branch silently drops the name, which is exactly
  // what the two P1 Codex comments flagged. `services/web3/wagmiConfig.tsx`
  // always adds mainnet to `enabledChains` for this reason; pulling the
  // `chainId: 1` client here is the same pattern `useDisplayName` uses. If
  // mainnet isn't reachable (offline, bad Alchemy key) the ENS lookup catches
  // and we fall through — no worse than the current behavior on hardhat.
  const mainnetPublicClient = usePublicClient({ chainId: 1 });
  const { address: connectedAddress } = useAccount();

  const lensesParam = searchParams.get("lenses");
  // `URLSearchParams.get` returns `null` when the param is absent, `""` when
  // present with empty value (`?lenses=`), and the string otherwise. A
  // truthy check collapses `null` and `""` into the same branch, but they
  // mean different things under ADR-0031: `null` = "no explicit lenses,
  // use defaults"; `""` = "explicitly scope to nothing" (e.g. a share-link
  // stripped of lens addresses — must NOT widen to default content).
  // Use `!== null` everywhere we care about the parameter's presence.
  const hasLensesParam = lensesParam !== null;

  // System tail-fallback tier (ADR-0039). The EFS content account makes
  // buildathon datasets visible to fresh users; SystemAccount remains the
  // final system fallback.
  // The bootstrap/system content (root, `/transports/*`, official defaults)
  // is authored by `SystemAccount` (ADR-0053), NOT by `Indexer.DEPLOYER()`
  // (which now returns `owner()` — the Safe post-transfer, which authors
  // nothing). So the system default lens must be the SystemAccount address;
  // we read it from the named deployment (deployedContracts.ts), the same
  // way the explorer reads every other deployed address. Mainnet/post-demo
  // can replace this list with a user-configurable one.
  const { data: systemAccountInfo } = useDeployedContractInfo({ contractName: "SystemAccount" });
  const systemAccountAddress = systemAccountInfo?.address;

  // AGENT-NOTE (ADR-0048): `systemLenses` carries the EFS content account
  // followed by SystemAccount. There is no longer an unfiltered read path — the unfiltered
  // `getDirectoryPage` listing fallback was removed, so every directory read is
  // lens-scoped through `getDirectoryPageFiltered`. An empty `lensAddresses`
  // FAILS SAFE: the FileBrowser directory hooks are disabled and the grid
  // renders empty rather than showing unfiltered content. The remaining work,
  // when the mainnet TODO above replaces this list with a user-configurable
  // list, is to give the empty-list case a FILTERED listing (so the view isn't
  // simply blank) — NOT to re-introduce an unfiltered path. (TopicTree's own lens
  // read is not yet exclude-filtered — see docs/FUTURE_WORK.md.)
  // See the matching note at `defaultLensesForContainer` in utils/efs/containers.ts.
  // A network added in Settings → Networks (ADR-0072) adds one default lens: the deploy key that
  // wrote its demo content, after the EFS content account and before SystemAccount.
  // The lens holds only while the key has sent nothing beyond its recorded deploy: a key someone
  // kept could otherwise post under it later. Until that one read answers, the lens is left out.
  const customNetwork = useMemo(() => customNetworkFor(targetNetwork.id), [targetNetwork.id]);
  const [customLenses, setCustomLenses] = useState<string[]>();
  useEffect(() => {
    setCustomLenses(undefined);
    const n = customNetwork;
    if (!n?.lenses.length || !publicClient || n.record.txs === undefined) return;
    let live = true;
    void publicClient
      .getTransactionCount({ address: n.record.deployer })
      .then(count => live && count === n.record.txs!.length && setCustomLenses(n.lenses))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [customNetwork, publicClient]);
  const systemLenses = useMemo(() => {
    const out: string[] = [EFS_CONTENT_LENS, ...(customLenses ?? [])];
    if (systemAccountAddress) out.push(systemAccountAddress);
    return out;
  }, [systemAccountAddress, customLenses]);

  const lensAddresses = useMemo(() => {
    return defaultLensesForContainer({
      container: currentContainer,
      connectedAddress,
      explicitLenses: hasLensesParam ? resolvedLensAddresses : null,
      // Web of trust is not yet designed (ADR-0039). Empty array today;
      // slot exists so adding it later is a config-only change.
      webOfTrust: [],
      systemLenses,
    });
  }, [hasLensesParam, connectedAddress, resolvedLensAddresses, currentContainer, systemLenses]);

  const { data: rootUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "rootAnchorUID",
  });
  const { data: dataSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "DATA_SCHEMA_UID",
  });
  const { data: anchorSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "ANCHOR_SCHEMA_UID",
  });
  const { data: propertySchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "PROPERTY_SCHEMA_UID",
  });
  // PIN (cardinality 1) and TAG (cardinality N) are sibling schemas served by EdgeResolver
  // (ADR-0041). Both UIDs are mirrored on the Indexer for convenient one-source reads.
  const { data: pinSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "PIN_SCHEMA_UID",
  });
  const { data: tagSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "TAG_SCHEMA_UID",
  });
  const { data: mirrorSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "MIRROR_SCHEMA_UID",
  });

  const { data: indexerInfo } = useDeployedContractInfo({ contractName: "Indexer" });
  const { data: sortOverlayInfo } = useDeployedContractInfo({ contractName: "EFSSortOverlay" });
  // OverviewPane (Task 13) reads file content via the router. This is a deployed
  // contract whose address isn't known until after `yarn deploy`, so pull it the
  // same way `indexerInfo`/`sortOverlayInfo` are pulled above.
  const { data: routerInfo } = useDeployedContractInfo({ contractName: "EFSRouter" });
  const { data: easAddressRaw } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "getEAS",
  });

  const indexerAddress = indexerInfo?.address as `0x${string}` | undefined;
  const sortOverlayAddress = sortOverlayInfo?.address as `0x${string}` | undefined;
  const easAddress = easAddressRaw as `0x${string}` | undefined;

  // Resolved display name for the current container via ADR-0034 `name`
  // PROPERTY cascade with deployer fallback (ADR-0016). Surfaces persona /
  // ENS / property-bound labels in PathBar, ContainerInfoPanel, and the tab
  // title.
  //
  // The third arg is the *container root* UID, not the leaf. For schema /
  // attestation containers the `name` PROPERTY is attached to the alias
  // anchor at root (ADR-0033 §2); navigating into a sub-path would otherwise
  // cause `useContainerName` to resolve labels off a descendant anchor and
  // mislabel the header with whatever short-hex or PROPERTY happens to live
  // there. `currentPath[0].uid` is the seed UID set during path resolution
  // (alias anchor when one exists, else the raw container UID), so it stays
  // stable across sub-path navigation within the same container.
  const { name: containerDisplayName } = useContainerName(
    currentContainer,
    connectedAddress,
    currentPath[0]?.uid ?? null,
  );

  // Lenses Resolution Effect — only needed for ENS name resolution in explicit ?lenses= param.
  // Cancel-guarded: ENS lookups are slow and a rapid `?lenses=` change can
  // complete out of order. Without the `cancelled` flag a stale query's
  // resolution could overwrite a newer one's addresses (or its "done" signal),
  // leaving the explorer rendering with the wrong lenses until the next nav.
  useEffect(() => {
    // Skip ONLY when the param is absent. An empty string (`?lenses=`) is
    // an explicit "scope to nothing" signal under ADR-0031 and must continue
    // through the resolver loop — `.split(",").filter(Boolean)` naturally
    // produces an empty name list, the loop is a no-op, and the resolver
    // writes `resolvedLensAddresses = []` at the bottom. Without this
    // distinction, navigating from `?lenses=alice.eth` to `?lenses=` would
    // leave a stale resolved list in state and silently broaden results.
    if (lensesParam === null) {
      setIsResolvingLenses(false);
      return;
    }

    let cancelled = false;

    const resolveLenses = async () => {
      setIsResolvingLenses(true);

      const lensNames = lensesParam
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      const resolvedAddresses: string[] = [];

      for (const name of lensNames) {
        if (cancelled) return;
        // Lowercase once for suffix/prefix classification. ENS is
        // case-insensitive by spec (ENSIP-15 requires canonicalization before
        // resolution), and 0x/0X are equivalent for hex addresses. A URL like
        // `?lenses=Vitalik.ETH,0X1a2b…` must resolve identically to the
        // lowercase version — otherwise `resolvedLensAddresses` silently
        // drops the mixed-case tokens and the explorer falls back to the
        // default chain, breaking URL shareability (ADR-0031 / ADR-0033).
        const classifier = name.toLowerCase();
        if (classifier.endsWith(".eth")) {
          try {
            // Pass the lowercased label to viem; ENS resolution is insensitive
            // but some upstream libraries fail-closed on mixed case. A proper
            // UTS-46 `normalize()` is correct-er but lowercase covers the
            // `?lenses=Vitalik.ETH` class of regressions at zero cost.
            //
            // Resolve on MAINNET, not the active (hardhat) chain — hardhat has
            // no ENS registry, so using `publicClient` throws and the catch
            // silently drops the token, leaving the explorer to render the
            // wrong fallback lens. `mainnetPublicClient` is always present
            // (mainnet is unconditionally added in wagmiConfig for this
            // purpose); guard + skip if somehow absent.
            const addr = mainnetPublicClient
              ? await mainnetPublicClient.getEnsAddress({ name: classifier })
              : undefined;
            if (cancelled) return;
            // viem returns a checksummed address on success; normalize defensively
            // in case a future wagmi/viem version relaxes this.
            if (addr && isAddress(addr, { strict: false })) {
              resolvedAddresses.push(getAddress(addr));
            }
          } catch (e) {
            if (cancelled) return;
            console.error(`Failed to resolve ENS name ${name}`, e);
          }
        } else if (classifier.startsWith("0x") && name.length === 42) {
          // Validate raw-hex before forwarding downstream: wagmi/viem contract
          // reads pass lens addresses as an `address[]` and throw
          // InvalidAddressError on malformed entries, which would break
          // lens-scoped browsing wholesale rather than ignoring the bad
          // token. Accept any valid hex regardless of checksum case
          // (`strict: false`) — users hand-typing URLs won't have a correct
          // EIP-55 checksum — and normalize via getAddress so downstream
          // dedup / comparison is case-stable.
          //
          // Validate against `classifier` (lowercased prefix) rather than the
          // original `name`: viem rejects `0X…`-prefixed strings as invalid,
          // so an explicit token like `?lenses=0X1a2b…` would silently drop
          // despite the classifier check accepting it. `getAddress` normalizes
          // to checksummed form regardless of input case.
          if (isAddress(classifier, { strict: false })) {
            resolvedAddresses.push(getAddress(classifier as `0x${string}`));
          } else {
            console.warn(`Ignoring invalid lens address in ?lenses=: ${name}`);
          }
        } else {
          console.warn(`Ignoring unrecognized lens token in ?lenses=: ${name}`);
        }
      }

      if (cancelled) return;
      setResolvedLensAddresses(resolvedAddresses);
      setIsResolvingLenses(false);
    };

    resolveLenses();

    return () => {
      cancelled = true;
    };
  }, [lensesParam, mainnetPublicClient]);

  // Chain-switch reset (Codex P2, rounds 2–3). Runtime network switching
  // (hardhat 31337 ↔ Sepolia 11155111) re-keys `publicClient`, so the Path
  // Resolution Effect below re-fires. Until it completes, the OLD chain's
  // resolved `currentAnchorUID` / `currentPath` / `currentContainer` stay
  // exposed to the write controls (FileActionsBar + any open CreateItemModal,
  // which reads `currentAnchorUID` LIVE at submit time) — a submit in that
  // window would create under a stale-chain parent while the wallet guard
  // already points at the NEW chain. Clear the resolved anchor synchronously on
  // the id change and re-assert `isResolving`; the `key={targetNetwork.id}` on
  // FileActionsBar force-closes an open creation modal.
  //
  // This MUST be declared BEFORE the Path Resolution Effect so it runs first in
  // the commit: for a root-level switch (no path segments) that effect resolves
  // the new root SYNCHRONOUSLY in the same flush, so a reset running *after* it
  // would clear the freshly-resolved root and leave `isResolving` stuck with no
  // rerun (rootUID may not change again). Running first, we clear then the
  // resolver re-resolves. The first (mount) run is skipped.
  const didMountChainRef = useRef(false);
  useEffect(() => {
    if (!didMountChainRef.current) {
      didMountChainRef.current = true;
      return;
    }
    setCurrentAnchorUID(null);
    setCurrentPath([]);
    setCurrentContainer(null);
    setUrlFile(null);
    resolvedFolderRef.current = null;
    setPathError(null);
    setIsResolving(true);
  }, [targetNetwork.id]);

  // Grace-period timer for the "system unreachable" state. Reset on every chain switch; if the
  // system schema reads still haven't landed when it fires, the gate below shows a switch hint
  // instead of hanging on "Loading System..." forever.
  useEffect(() => {
    setSystemReadTimedOut(false);
    const t = setTimeout(() => setSystemReadTimedOut(true), 12000);
    return () => clearTimeout(t);
  }, [targetNetwork.id]);

  // Path Resolution Effect — cancel-guarded.
  //
  // Path resolution fires an arbitrary number of async `resolvePath` RPC reads
  // (one per segment, plus classifier + optional alias lookup). Rapid navigation
  // — especially on slow RPC — can leave an older resolution in flight after
  // the URL has already moved on; without cancellation, that stale resolution
  // would clobber `currentPath` / `currentAnchorUID` / `currentContainer` and
  // the UI would silently mutate a different folder than the URL indicates.
  // That's a create/delete correctness hazard, not just a cosmetic glitch.
  //
  // We flip `cancelled` in the effect cleanup and short-circuit before every
  // `setState` after an `await`. `setIsResolving(true)` at the top is the only
  // pre-await mutation; the cleanup itself overlaps with React's commit of the
  // next effect run, which will re-assert `setIsResolving(true)` immediately.
  useEffect(() => {
    // Wait for easAddress too — the top-level classifier needs it to
    // distinguish schema / attestation UIDs from anchor names. Running
    // before it loads misclassifies 64-hex segments as anchors.
    // `dataSchemaUID` is needed for last-segment file-leaf resolution
    // (mirrors EFSRouter.request: file anchors live under DATA_SCHEMA_UID,
    // not the default generic schema that `resolvePath` queries).
    if (
      !rootUID ||
      rootUID === "0x0000000000000000000000000000000000000000000000000000000000000000" ||
      !publicClient ||
      !easAddress ||
      !dataSchemaUID
    ) {
      return;
    }

    const chainId = publicClient.chain.id;
    const indexerConfig = contracts?.[chainId]?.Indexer;

    if (!indexerConfig) {
      console.error("Indexer contract not found for chain", chainId);
      return;
    }

    // `pathSegments` comes from the URL fragment (see `useHashRoute` above).
    const segments = pathSegments;
    const inputs = [rootUID, publicClient, mainnetPublicClient, easAddress, dataSchemaUID];
    const ZERO_UID = "0x0000000000000000000000000000000000000000000000000000000000000000";

    let cancelled = false;

    const resolveUrlPath = async () => {
      // Fast path: the URL only added or dropped a trailing segment on the folder
      // we already resolved (file select / close / back-forward between files).
      // Keep the folder and skip the dimmed whole-path walk; a trailing segment
      // that isn't a file (a subfolder) falls through to the full resolution.
      const prev = resolvedFolderRef.current;
      if (prev && prev.inputs.every((v, i) => v === inputs[i])) {
        const change = classifyPathChange(prev.segments, segments);
        if (change === "same") {
          setUrlFile(null);
          return;
        }
        if (change === "child") {
          try {
            const fileUID = (await publicClient.readContract({
              address: indexerConfig.address as `0x${string}`,
              abi: indexerConfig.abi,
              functionName: "resolveAnchor",
              args: [prev.folderUID, segments[segments.length - 1], dataSchemaUID as `0x${string}`],
            })) as `0x${string}`;
            if (cancelled) return;
            if (fileUID !== ZERO_UID) {
              setUrlFile({ uid: fileUID, name: segments[segments.length - 1] });
              return;
            }
          } catch (e) {
            if (cancelled) return;
            console.warn("File lookup failed; re-resolving the full path", e);
          }
        }
      }

      resolvedFolderRef.current = null;
      setIsResolving(true);
      setPathError(null);

      try {
        let container: ClassifiedContainer | null = null;
        let walkSegments = segments;
        let seedUID: `0x${string}` = rootUID as `0x${string}`;
        let rootLabel = "Topics";

        if (segments.length > 0) {
          const classified = await classifyTopLevelSegment(segments[0], {
            publicClient,
            mainnetPublicClient,
            easAddress,
          });
          if (cancelled) return;
          if (classified.kind !== "anchor") {
            container = classified;
            seedUID = classified.uid;
            walkSegments = segments.slice(1);
            rootLabel = classified.displayName;

            // ADR-0033 §2: for schema / attestation containers, prefer an
            // *alias anchor* at root (name = the UID in lowercase 0x-hex) as the
            // walk seed. EFS-native TAGs / PROPERTYs / sub-anchors live on the
            // alias; the raw UID is kept on `container` so the info panel still
            // shows EAS data. Falls through to raw UID if no alias exists — the
            // file browser renders empty, matching the router's JSON fallback.
            if (classified.kind === "schema" || classified.kind === "attestation") {
              try {
                const aliasUID = (await publicClient.readContract({
                  address: indexerConfig.address as `0x${string}`,
                  abi: indexerConfig.abi,
                  functionName: "resolvePath",
                  args: [rootUID as `0x${string}`, classified.uid.toLowerCase()],
                })) as `0x${string}`;
                if (cancelled) return;
                if (aliasUID && aliasUID !== "0x0000000000000000000000000000000000000000000000000000000000000000") {
                  seedUID = aliasUID;
                }
              } catch (e) {
                if (cancelled) return;
                console.warn("Alias anchor lookup failed; falling back to raw UID", e);
              }
            }
          }
        }

        // Seed head PathItem. `urlSegment` carries the verbatim user-typed
        // segment for container walks (address/schema/attestation) so URL
        // builders can round-trip even when `name` is a shortened display
        // label like `0x8626…1199`. Anchor walks leave it unset — the head
        // is the root anchor and is never written to the URL.
        const resolvedPath: PathItem[] = [
          {
            uid: seedUID,
            name: rootLabel,
            urlSegment: container ? container.rawSegment : undefined,
          },
        ];
        let currentUID: `0x${string}` = seedUID;
        // Set when the LAST segment resolves as a DATA-schema file leaf (vs a
        // generic folder): the walk stops at the parent and the file is selected.
        let file: { uid: `0x${string}`; name: string } | null = null;

        for (let i = 0; i < walkSegments.length; i++) {
          const segment = walkSegments[i];
          const isLast = i === walkSegments.length - 1;

          // Mirror EFSRouter.request (EFSRouter.sol §container walk):
          //   - intermediate segments must be folders (generic-schema anchors) → resolvePath
          //   - the last segment may be a file leaf (DATA-schema anchor) OR a folder; try
          //     DATA first, fall back to generic. Without this fallback, deep-linking to
          //     `/explorer/docs/readme.txt` 404s even though the router serves the same
          //     URL correctly — the debug UI and the public router would silently disagree.
          let childUID: `0x${string}` = ZERO_UID;
          if (isLast) {
            childUID = (await publicClient.readContract({
              address: indexerConfig.address as `0x${string}`,
              abi: indexerConfig.abi,
              functionName: "resolveAnchor",
              args: [currentUID, segment, dataSchemaUID as `0x${string}`],
            })) as `0x${string}`;
            if (cancelled) return;
            // The DATA-schema lookup succeeding means the last segment is a file
            // leaf (not a folder): open its parent folder with the file selected.
            if (childUID !== ZERO_UID) {
              file = { uid: childUID, name: segment };
              break;
            }
          }
          if (childUID === ZERO_UID) {
            childUID = (await publicClient.readContract({
              address: indexerConfig.address as `0x${string}`,
              abi: indexerConfig.abi,
              functionName: "resolvePath",
              args: [currentUID, segment],
            })) as `0x${string}`;
            if (cancelled) return;
          }

          if (childUID === ZERO_UID) {
            // "Folder" in the error text kept deliberately for intermediate segments;
            // for the last segment we checked both folder and file so the user's path
            // is genuinely missing either way.
            // `segment` is ALREADY decoded (pathSegmentsFromPathname maps
            // decodeURIComponent). Do NOT decode again — a name with a literal
            // percent (e.g. `10%` from `/explorer/10%25`) would throw URIError.
            const errorMsg = `'${segment}' not found in path.`;
            console.warn(errorMsg);
            setPathError(errorMsg);
            setIsResolving(false);
            return;
          }

          // `name` is the decoded on-chain name (segment is already decoded).
          // `urlSegment` must be the ENCODED form so URL builders (which use it
          // verbatim) round-trip losslessly — re-encode the decoded segment rather
          // than decoding it a second time (the old code double-decoded, throwing
          // URIError on names with a literal `%`, and stored a decoded value in a
          // field used raw in the URL).
          resolvedPath.push({ uid: childUID, name: segment, urlSegment: encodeURIComponent(segment) });
          currentUID = childUID;
        }

        if (cancelled) return;
        setCurrentPath(resolvedPath);
        setCurrentAnchorUID(currentUID);
        setUrlFile(file);
        setCurrentContainer(container);
        resolvedFolderRef.current = {
          inputs,
          segments: file ? segments.slice(0, -1) : segments,
          folderUID: currentUID,
        };

        // localStorage writes are side-effects on global state; keep them
        // inside the cancel guard so a stale resolution can't promote a
        // revisited address/attestation to the top of the "recent" list.
        if (container?.kind === "address" && container.address) {
          try {
            const KEY = "efs.recentAddresses";
            const raw = window.localStorage.getItem(KEY);
            const prev: string[] = raw ? JSON.parse(raw) : [];
            const filtered = prev.filter(a => a.toLowerCase() !== container.address!.toLowerCase());
            const next = [container.address, ...filtered].slice(0, 20);
            window.localStorage.setItem(KEY, JSON.stringify(next));
          } catch {
            // ignore
          }
        }

        if (container?.kind === "attestation" && container.uid) {
          try {
            const KEY = "efs.recentAttestations";
            const raw = window.localStorage.getItem(KEY);
            const prev: string[] = raw ? JSON.parse(raw) : [];
            const filtered = prev.filter(a => a.toLowerCase() !== container.uid.toLowerCase());
            const next = [container.uid, ...filtered].slice(0, 20);
            window.localStorage.setItem(KEY, JSON.stringify(next));
          } catch {
            // ignore
          }
        }
      } catch (err) {
        if (cancelled) return;
        console.error("Failed to resolve path", err);
        setPathError("Failed to resolve path due to an error.");
      } finally {
        if (!cancelled) setIsResolving(false);
      }
    };

    resolveUrlPath();

    return () => {
      cancelled = true;
    };
    // Keyed on the path's identity (`pathKey`), not the options: a lens or
    // sort change doesn't re-walk the path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootUID, pathKey, historyPops, publicClient, mainnetPublicClient, easAddress, dataSchemaUID]);

  // A folder change used to be a page load, which reset the explorer's UI.
  // Fragment navigation keeps the explorer mounted, so reset that per-view UI
  // here: the overlay sidebar (TopicTree's address/schema jumps don't close it),
  // the info band, the filter drawer, reversed order, and the list's scroll.
  const listScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setIsSidebarOpen(false);
    setIsInfoOpen(false);
    setIsFilterDrawerOpen(false);
    setReverseOrder(false);
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [currentAnchorUID]);

  useEffect(() => {
    const onPop = () => setHistoryPops(n => n + 1);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Keep the browser tab title in sync with the deepest path segment. When
  // the container has a resolved display name (ENS / persona / property)
  // and we're at the container root, prefer it over the short-hex label.
  useEffect(() => {
    const leaf = currentPath[currentPath.length - 1];
    const atRoot = currentPath.length === 1;
    const label = (atRoot && containerDisplayName) || leaf?.name?.trim();
    document.title = label ? `${label} - EFS` : "File Explorer - EFS";
  }, [currentPath, containerDisplayName]);

  const pathUrl = (newPathItems: PathItem[], params: URLSearchParams = searchParams) => {
    // The first path item is the container root; we skip it in the URL only for
    // anchor walks (where the head *is* rootUID, not a URL segment). For
    // address/schema/attestation containers, the first item *is* a URL segment
    // (e.g. "vitalik.eth"). Prefer `urlSegment` over `name` because `name` may
    // be a shortened display label (e.g. `0x8626…1199`) that won't round-trip
    // through the top-level container classifier.
    const skipHead = newPathItems[0]?.uid === rootUID;
    const urlSegments = newPathItems.slice(skipHead ? 1 : 0).map(p => p.urlSegment ?? encodeURIComponent(p.name));
    return formatHashRoute({ chain: route?.chain, segments: urlSegments, params });
  };

  const navigateToPath = (newPathItems: PathItem[]) => pushHashRoute(pathUrl(newPathItems));

  // Selecting / closing / stepping a file only changes the route's trailing
  // file segment: the explorer stays mounted and the resolution effect takes
  // its one-segment fast path. Back/forward restore these entries the same way.
  const setFileUrl = (file: { uid: string; name: string } | null, { replace = false } = {}) => {
    // Set `urlFile` with the URL write (not after the async re-resolution) so
    // the preview never sees a stale target.
    setUrlFile(file ? { uid: file.uid, name: file.name } : null);
    const url = file ? pathUrl([...currentPath, { uid: file.uid, name: file.name }]) : pathUrl(currentPath);
    if (replace) replaceHashRoute(url);
    else pushHashRoute(url);
  };

  const handleSortChange = (sortInfoUID: string | null) => {
    const currentQuery = new URLSearchParams(searchParams.toString());
    if (sortInfoUID) currentQuery.set("sort", sortInfoUID);
    else currentQuery.delete("sort");
    pushHashRoute(pathUrl(currentPath, currentQuery));
  };

  // A link's chain that can't be shown as-is: say so, never show another chain.
  if (route && routeChain.kind === "switching") {
    return (
      <div className="flex justify-center items-center gap-2 py-16 opacity-70">
        <span className="loading loading-spinner loading-sm" />
        Switching to {networkLabel(routeChain.chain)}…
      </div>
    );
  }
  if (route && (routeChain.kind === "unsupported" || routeChain.kind === "wallet-elsewhere")) {
    return <RouteChainNotice status={routeChain} route={route} />;
  }

  if (
    !rootUID ||
    !dataSchemaUID ||
    !anchorSchemaUID ||
    !propertySchemaUID ||
    !pinSchemaUID ||
    !tagSchemaUID ||
    !mirrorSchemaUID
  ) {
    if (systemReadTimedOut) {
      const label = networkLabel(targetNetwork);
      const flavor = inferNetworkFlavor(targetNetwork.id);
      const advice =
        flavor === "local"
          ? "Start a local chain (`yarn preview`, or `yarn fork` + `yarn deploy`), or switch network at the top-right."
          : flavor === "devnet"
            ? "The devnet may be down or resetting — switch to Sepolia at the top-right, or try again shortly."
            : "The RPC may be unreachable or rate-limited — try again, or switch network at the top-right.";
      return (
        <div className="flex flex-col items-center gap-3 py-16 px-4 text-center">
          <div className="text-2xl">⚠️ Can&apos;t reach {label}</div>
          <p className="opacity-70 max-w-md text-sm">
            The explorer couldn&apos;t read the EFS contracts from {label}&apos;s RPC. {advice}
          </p>
        </div>
      );
    }
    return <div>Loading System...</div>;
  }
  if (isResolvingLenses) return <div>Resolving Lenses...</div>;

  const containerKind = currentContainer?.kind ?? "anchor";

  // Overview edit/create gate. The README is written under the connected wallet,
  // and the pane renders first-lens-wins — so a write only becomes visible if the
  // connected wallet is the *highest-priority* lens. A lower-priority writer's
  // README stays hidden behind whoever already wins (e.g. `?lenses=bob,alice`
  // with Alice connected and Bob's README rendered), so a save would spend the
  // transactions yet never appear. Restrict authoring to `lensAddresses[0]` to
  // guarantee the connected wallet's Overview is the one shown.
  //
  // It also requires a parent the README anchor can attach to: any real anchor, or
  // an address-container root, whose README anchor is attested with
  // `refUID = 0, recipient = addr` (see `childAnchorParent`). A raw schema /
  // attestation root (no alias anchor) can't hold children: the upload helper
  // would deploy SSTORE2 chunks then revert on that invalid `refUID`.
  const writerIsTopLens = !!connectedAddress && lensAddresses[0]?.toLowerCase() === connectedAddress.toLowerCase();
  // Overviews are folder-scoped. A file deep link never makes the file anchor
  // current (path resolution stops at its parent), so the editor can't save a
  // README "inside" a file (Codex P2).
  const overviewEditable =
    writerIsTopLens && canAttachChildAnchor({ container: currentContainer, parentAnchorUID: currentAnchorUID });

  return (
    <div className="flex flex-col h-screen w-full bg-base-100 p-4 gap-3">
      <div
        className={`flex flex-col rounded-xl bg-base-200 shadow-lg flex-grow overflow-hidden terminal-panel ${
          isResolving || isResolvingLenses ? "opacity-50 pointer-events-none" : ""
        }`}
      >
        {/* PathBar — prominent navigation control, inside the framed panel */}
        <div className="px-3 pt-3 pb-2 border-b border-base-content/10">
          <PathBar
            currentPath={currentPath}
            containerKind={containerKind}
            lensAddresses={lensAddresses}
            container={currentContainer}
            containerDisplayName={containerDisplayName}
            isInfoOpen={isInfoOpen}
            onToggleInfo={() => setIsInfoOpen(v => !v)}
            onToggleSidebar={() => setIsSidebarOpen(v => !v)}
            disabled={isResolving || isResolvingLenses}
          />
        </div>

        {/* Container info band — expand/collapse controlled by PathBar's ITEM button */}
        {!pathError && isInfoOpen && (
          <div className="px-3 pt-3">
            <ContainerInfoPanel
              container={currentContainer}
              currentAnchorUID={currentAnchorUID}
              connectedAddress={connectedAddress}
              easAddress={easAddress}
              pathName={currentPath[currentPath.length - 1]?.name}
              containerDisplayName={containerDisplayName}
              expanded={isInfoOpen}
            />
          </div>
        )}

        {pathError && (
          <div role="alert" className="alert alert-error m-3">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="stroke-current shrink-0 h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <span>{pathError}</span>
          </div>
        )}

        <div className="relative flex flex-row gap-3 flex-grow overflow-hidden">
          {/* Left Pane — sidebar tree. On `lg+` always visible; below `lg` rendered as an overlay
              when `isSidebarOpen`, with a backdrop to dismiss. */}
          {isSidebarOpen && (
            <div
              className="lg:hidden absolute inset-0 bg-black/40 z-10"
              onClick={() => setIsSidebarOpen(false)}
              aria-label="Close sidebar"
            />
          )}
          <aside
            className={`${
              isSidebarOpen ? "absolute top-0 left-0 bottom-0 z-20 bg-base-200 shadow-xl" : "hidden"
            } lg:static lg:block lg:shadow-none lg:bg-transparent w-64 flex-shrink-0 border-r border-base-300 overflow-y-auto p-2`}
          >
            <TopicTree
              rootUID={rootUID}
              selectedUID={currentAnchorUID}
              activeContainer={currentContainer}
              lensAddresses={lensAddresses}
              // Whenever the URL carries `?lenses=` (even empty), the sidebar must
              // stay lens-scoped so it doesn't silently render the unscoped tree —
              // ADR-0031 "explicit param must not widen results".
              explicitLenses={hasLensesParam}
              activeSortInfoUID={activeSortInfoUID}
              sortOverlayAddress={sortOverlayAddress}
              sortRefreshKey={sortRefreshKey}
              treeRefresh={treeRefresh}
              onSelect={(_uid, path) => {
                navigateToPath(path);
                setIsSidebarOpen(false);
              }}
              expandedUIDs={new Set(currentPath.map(p => p.uid))}
            />
          </aside>

          {/* Middle Pane — Overview (Task 13). Renders the directory's Overview
              markdown/file when one exists; the pane itself returns null when
              there's no Overview, so the layout naturally falls back to the
              two-pane (tree + file) arrangement. Hidden below `lg` to mirror
              how the tree `<aside>` collapses on narrow screens.
              Overviews are FOLDER-SCOPED; a file deep link shows its parent
              folder's Overview, since the file is never the current anchor. */}
          {!pathError && (
            <div className="hidden lg:block">
              <OverviewPane
                key={currentAnchorUID ?? "none"}
                chainId={targetNetwork.id}
                anchorUID={currentAnchorUID as `0x${string}` | null}
                lensAddresses={lensAddresses}
                resourcePathNames={buildRouterPathNames(currentContainer, currentPath)}
                publicClient={publicClient}
                routerAddress={routerInfo?.address as `0x${string}` | undefined}
                routerAbi={routerInfo?.abi}
                dataSchemaUID={dataSchemaUID as `0x${string}` | undefined}
                refreshKey={overviewRefreshKey}
                canEdit={overviewEditable}
                editAnchorUID={currentAnchorUID as `0x${string}` | undefined}
                editAnchorParent={
                  currentAnchorUID
                    ? childAnchorParent({
                        container: currentContainer,
                        parentAnchorUID: currentAnchorUID as `0x${string}`,
                      })
                    : undefined
                }
                anchorSchemaUID={anchorSchemaUID as `0x${string}` | undefined}
                propertySchemaUID={propertySchemaUID as `0x${string}` | undefined}
                pinSchemaUID={pinSchemaUID as `0x${string}` | undefined}
                tagSchemaUID={tagSchemaUID as `0x${string}` | undefined}
                mirrorSchemaUID={mirrorSchemaUID as `0x${string}` | undefined}
                indexerAddress={indexerAddress}
                onOverviewSaved={() => {
                  clearFetchFileContentCache();
                  setOverviewRefreshKey(k => k + 1);
                  // Re-resolve excludes (NOT a plain directory refetch): an Overview
                  // save creates /tags/system on the fly when it's absent — on a real
                  // deploy /tags exists but /tags/system is only created on first save,
                  // so the exclude defs go stale and the new system README would show.
                  // A dedicated key drives the exclude resolver (which HOLDS via
                  // excludesPending while re-resolving, then drives a FILTERED refetch
                  // via depsKey) — decoupled from directoryRefreshKey so it can't race
                  // an unfiltered refetch (Codex P2).
                  setExcludeRefreshKey(k => k + 1);
                }}
              />
            </div>
          )}

          {/* Right Pane — file actions + browser + (optional) tag drawer */}
          <section className="flex-grow flex flex-col min-w-0">
            {!pathError && (
              <FileActionsBar
                // Remount on chain switch so an already-open CreateItemModal
                // (whose open state lives inside FileActionsBar) is force-closed
                // before write controls re-expose for the new chain. Pairs with
                // the chain-switch reset effect that clears the resolved anchor
                // (Codex P2). Remount on folder change too: fragment navigation
                // (Back included) keeps the explorer mounted, and a modal left
                // open would submit into the new folder, not the one it began in.
                key={`${targetNetwork.id}:${currentAnchorUID ?? "none"}`}
                currentAnchorUID={currentAnchorUID}
                container={currentContainer}
                anchorSchemaUID={anchorSchemaUID}
                dataSchemaUID={dataSchemaUID}
                propertySchemaUID={propertySchemaUID}
                pinSchemaUID={pinSchemaUID}
                tagSchemaUID={tagSchemaUID}
                mirrorSchemaUID={mirrorSchemaUID}
                indexerAddress={indexerAddress}
                easAddress={easAddress}
                sortOverlayAddress={sortOverlayAddress}
                lensAddresses={lensAddresses}
                activeSortInfoUID={activeSortInfoUID}
                onSortChange={handleSortChange}
                onSortProcessed={() => setSortRefreshKey(k => k + 1)}
                reverseOrder={reverseOrder}
                onReverseOrderChange={setReverseOrder}
                autoProcessKey={autoProcessKey}
                autoProcessSortUIDs={autoProcessSortUIDs}
                isFilterDrawerOpen={isFilterDrawerOpen}
                onToggleFilterDrawer={() => setIsFilterDrawerOpen(prev => !prev)}
                onFileCreated={sortUIDs => {
                  setAutoProcessSortUIDs(sortUIDs);
                  setAutoProcessKey(k => k + 1);
                  setDirectoryRefreshKey(k => k + 1);
                }}
                onFolderCreated={() => {
                  setSortRefreshKey(k => k + 1);
                  setDirectoryRefreshKey(k => k + 1);
                  refreshTreeFolder(currentAnchorUID);
                }}
                onListCreated={() => {
                  setDirectoryRefreshKey(k => k + 1);
                }}
              />
            )}

            <div className="flex flex-row flex-grow overflow-hidden">
              <div ref={listScrollRef} className="flex-grow overflow-y-auto">
                {!pathError && (
                  <FileBrowser
                    // One instance per folder: hash navigation doesn't remount the
                    // explorer the way a page load did, so per-folder state
                    // (selection, paging) starts fresh here instead.
                    key={currentAnchorUID ?? "none"}
                    currentAnchorUID={currentAnchorUID}
                    dataSchemaUID={dataSchemaUID}
                    anchorSchemaUID={anchorSchemaUID}
                    lensAddresses={lensAddresses}
                    tagFilter={searchParams.get("tags") || ""}
                    drawerTagFilters={drawerTagFilters}
                    currentPathNames={buildRouterPathNames(currentContainer, currentPath)}
                    activeSortInfoUID={activeSortInfoUID}
                    sortOverlayAddress={sortOverlayAddress}
                    sortRefreshKey={sortRefreshKey}
                    directoryRefreshKey={directoryRefreshKey}
                    excludeRefreshKey={excludeRefreshKey}
                    onFolderDeleted={() => refreshTreeFolder(currentAnchorUID)}
                    reverseOrder={reverseOrder}
                    onNavigate={(uid, name) => navigateToPath([...currentPath, { uid, name }])}
                    // The file the URL points at, and the URL write-back when the
                    // user selects (push) / steps (replace) / closes a file, so a
                    // previewed file is a shareable link and back/forward work.
                    urlFile={urlFile}
                    onFileSelect={setFileUrl}
                  />
                )}
              </div>
              {isFilterDrawerOpen && (
                <TagFilterDrawer
                  tagFilters={drawerTagFilters}
                  onUpdateFilter={(name, state) => setDrawerTagFilters(prev => ({ ...prev, [name]: state }))}
                  onAddTag={name => setDrawerTagFilters(prev => ({ ...prev, [name]: "neutral" }))}
                  onRemoveTag={name =>
                    setDrawerTagFilters(prev => {
                      const next = { ...prev };
                      delete next[name];
                      return next;
                    })
                  }
                />
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
