"use client";

import { useEffect, useState } from "react";
import { OverviewEditorModal } from "./OverviewEditorModal";
import { MarkdownView } from "~~/components/markdown/MarkdownView";
import { type UseItemOverviewArgs, useItemOverview } from "~~/hooks/efs/useItemOverview";
import { safeDownloadName } from "~~/utils/markdown/downloadName";

function DownloadCard({ bytes, fileName, note }: { bytes: Uint8Array; fileName: string; note: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const u = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [bytes]);
  return (
    <div className="text-sm">
      <p className="opacity-70 mb-2">{note}</p>
      {url && (
        <a className="btn btn-sm btn-outline" href={url} download={safeDownloadName(fileName)}>
          Download {safeDownloadName(fileName)}
        </a>
      )}
    </div>
  );
}

type OverviewPaneProps = Omit<UseItemOverviewArgs, "enabled"> & {
  /** False when the connected wallet can't author here, or the folder can't hold a README anchor. */
  canEdit?: boolean;
  /** Parent anchor for the README — equals the current anchor UID. */
  editAnchorUID?: `0x${string}`;
  /** How the README anchor attaches to `editAnchorUID` (`recipient` at an address-container root). */
  editAnchorParent?: { refUID: `0x${string}`; recipient: `0x${string}` };
  anchorSchemaUID?: `0x${string}`;
  propertySchemaUID?: `0x${string}`;
  pinSchemaUID?: `0x${string}`;
  tagSchemaUID?: `0x${string}`;
  mirrorSchemaUID?: `0x${string}`;
  indexerAddress?: `0x${string}`;
  onOverviewSaved?: () => void;
};

export function OverviewPane(props: OverviewPaneProps) {
  const {
    canEdit,
    editAnchorUID,
    editAnchorParent,
    anchorSchemaUID,
    propertySchemaUID,
    pinSchemaUID,
    tagSchemaUID,
    mirrorSchemaUID,
    indexerAddress,
    onOverviewSaved,
    ...overviewArgs
  } = props;
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  // Manual collapse override. `null` means follow the default: minimized while
  // there's no README, auto-expanded once one resolves. The caller remounts this
  // component per item (`key={anchorUID}`), so all local state resets on
  // navigation — each item re-evaluates against its own README from scratch.
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);

  const state = useItemOverview({ ...overviewArgs, enabled: overviewArgs.anchorUID != null });

  // Do we have everything needed to WRITE an Overview here? (false with no wallet,
  // when not the top lens, on a raw schema/attestation root, or before the schema
  // UIDs have loaded.)
  const writeReady = !!(
    canEdit &&
    editAnchorUID &&
    anchorSchemaUID &&
    overviewArgs.dataSchemaUID &&
    propertySchemaUID &&
    pinSchemaUID &&
    tagSchemaUID &&
    mirrorSchemaUID &&
    indexerAddress
  );
  const hasContent =
    state.kind === "markdown" ||
    state.kind === "binary" ||
    state.kind === "too-large" ||
    state.kind === "swarm" ||
    state.kind === "error";
  const canCreate = state.kind === "none" && writeReady; // no README, and we can add one
  const canShowEdit = state.kind === "markdown" && state.source === "onchain" && writeReady;
  const showMirrorDisabled = state.kind === "markdown" && state.source === "mirror";
  // Minimized while there's no README; auto-expanded once one resolves. A manual
  // toggle (`«`/`»`) overrides until the next navigation.
  const collapsed = userCollapsed ?? !hasContent;

  // The editor modal (portals itself to <body>). Edit when a README exists;
  // Create when there's none. Mutually exclusive by `state.kind`.
  const editorModal =
    (editing && state.kind === "markdown" && writeReady && (
      <OverviewEditorModal
        mode="edit"
        initialText={state.text}
        parentAnchorUID={editAnchorUID!}
        anchorParent={editAnchorParent}
        anchorSchemaUID={anchorSchemaUID!}
        dataSchemaUID={overviewArgs.dataSchemaUID!}
        propertySchemaUID={propertySchemaUID!}
        pinSchemaUID={pinSchemaUID!}
        tagSchemaUID={tagSchemaUID!}
        mirrorSchemaUID={mirrorSchemaUID!}
        indexerAddress={indexerAddress!}
        onSaved={() => {
          onOverviewSaved?.();
          setEditing(false);
        }}
        onClose={() => setEditing(false)}
      />
    )) ||
    (creating && canCreate && (
      <OverviewEditorModal
        mode="create"
        initialText=""
        parentAnchorUID={editAnchorUID!}
        anchorParent={editAnchorParent}
        anchorSchemaUID={anchorSchemaUID!}
        dataSchemaUID={overviewArgs.dataSchemaUID!}
        propertySchemaUID={propertySchemaUID!}
        pinSchemaUID={pinSchemaUID!}
        tagSchemaUID={tagSchemaUID!}
        mirrorSchemaUID={mirrorSchemaUID!}
        indexerAddress={indexerAddress!}
        onSaved={() => {
          onOverviewSaved?.();
          setCreating(false);
          // The refresh re-resolves to the new README; with no manual override
          // the pane auto-expands to reveal it.
        }}
        onClose={() => setCreating(false)}
      />
    ));

  // Nothing to show and nothing to add (no README, and no wallet / not the top
  // lens / a raw schema or attestation root) → no rail at all.
  if (!hasContent && !canCreate && state.kind !== "loading") return null;

  // Minimized rail — the default. Also the only form while loading or when the
  // item has no README but one can be added (the "+" affordance).
  if (collapsed || !hasContent) {
    const isAdd = canCreate; // state === "none" && writeReady
    return (
      <aside className="w-9 flex-shrink-0 border-r border-base-300 bg-base-100 flex flex-col items-center pt-2">
        {state.kind === "loading" ? (
          <span className="loading loading-spinner loading-xs mt-1 opacity-60" />
        ) : (
          <button
            className="btn btn-ghost btn-xs px-1 font-bold"
            onClick={() => (isAdd ? setCreating(true) : setUserCollapsed(false))}
            title={isAdd ? "Add an Overview" : "Show Overview"}
            aria-label={isAdd ? "Add an Overview" : "Show Overview"}
          >
            {isAdd ? "+" : "»"}
          </button>
        )}
        <span className="mt-2 text-[10px] font-semibold text-base-content/50 [writing-mode:vertical-rl]">Overview</span>
        {editorModal}
      </aside>
    );
  }

  // Expanded — a README exists and the pane is open.
  return (
    <aside className="w-96 flex-shrink-0 border-r border-base-300 overflow-y-auto bg-base-100">
      <div className="flex items-center justify-between px-3 py-2 border-b border-base-content/10">
        <span className="text-xs font-semibold text-base-content/70">Overview</span>
        <div className="flex items-center gap-1">
          {canShowEdit && (
            <button className="btn btn-ghost btn-xs" onClick={() => setEditing(true)} title="Edit this Overview">
              Edit
            </button>
          )}
          {showMirrorDisabled && (
            <button className="btn btn-ghost btn-xs" disabled title="Editing is only available for on-chain Overviews">
              Edit
            </button>
          )}
          <button
            className="btn btn-ghost btn-xs px-1 font-bold"
            onClick={() => setUserCollapsed(true)}
            title="Collapse Overview"
            aria-label="Collapse Overview"
          >
            «
          </button>
        </div>
      </div>
      <div className="p-3">
        {state.kind === "error" && <p className="text-error text-sm">{state.message}</p>}
        {state.kind === "swarm" && (
          <p className="text-sm opacity-80">
            This folder&apos;s README.md is stored on Swarm, which the Overview doesn&apos;t show. Open it in the file
            list to download it.
          </p>
        )}
        {state.kind === "too-large" && (
          <p className="text-sm opacity-70">Too large to preview ({Math.ceil(state.size / 1024)} KB).</p>
        )}
        {state.kind === "binary" && (
          <DownloadCard
            bytes={state.bytes}
            fileName={state.fileName}
            note={`This Overview file is not markdown (${state.contentType ?? "unknown type"}).`}
          />
        )}
        {state.kind === "markdown" && (
          <>
            <MarkdownView source={state.text} />
            {state.source === "mirror" && <p className="mt-4 text-[10px] opacity-50">served from an external mirror</p>}
          </>
        )}
      </div>
      {editorModal}
    </aside>
  );
}
