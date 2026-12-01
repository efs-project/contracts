"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDownTrayIcon } from "@heroicons/react/24/outline";
import { useClaimReader } from "~~/hooks/efs/useClaimReader";
import {
  type AuthorClaim,
  SwarmDownloadCancelled,
  fetchSwarmBytes,
  mirrorAction,
  outcomeOf,
  readAuthorClaim,
  swarmGatewayStatus,
  withTimeout,
} from "~~/utils/efs/swarmDownload";
import { TRANSPORT_LABELS } from "~~/utils/efs/transports";
import { safeDownloadName } from "~~/utils/markdown/downloadName";

type Outcome = { tone: "success" | "warning" | "error"; text: string };

// Full class names, so Tailwind keeps them.
const ALERT_CLASS: Record<Outcome["tone"], string> = {
  success: "alert alert-success",
  warning: "alert alert-warning",
  error: "alert alert-error",
};
const CLAIM_TIMEOUT_MS = 20_000;
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/**
 * Shown in place of a preview when the router served the file from Swarm.
 *
 * - The publisher recorded a fingerprint (`contentHash`): the file is fetched through the build's
 *   Bee gateway and checked; only a match is handed to `onVerified`, which previews it through the
 *   Explorer's normal (safe-for-its-type) preview. A mismatch is refused.
 * - No fingerprint: never previewed; the person may save it from an explicit "without checking" button.
 * - A fingerprint this Explorer can't read, or a link it can't open: nothing is fetched.
 *
 * Render it with a `key` per file and view, so a new file never inherits the last one's check or fetch.
 */
export const SwarmFileNotice = ({
  uri,
  fileAnchorUID,
  lensAddresses,
  fileName,
  onReload,
  onVerified,
  dark = false,
}: {
  /** The router's public Swarm root, or null for a Swarm link the Explorer can't open. */
  uri: string | null;
  fileAnchorUID: string;
  lensAddresses: string[];
  fileName: string;
  /** Re-read the file through the router (the check found the router's choice out of date). */
  onReload: () => void;
  /** Bytes that match the publisher's fingerprint, for the normal preview. */
  onVerified: (bytes: Uint8Array) => void;
  /** The fullscreen viewer has a dark backdrop. */
  dark?: boolean;
}) => {
  const reader = useClaimReader();
  const gateway = swarmGatewayStatus();
  useEffect(() => {
    if (gateway === "invalid")
      console.warn(
        "NEXT_PUBLIC_SWARM_GATEWAY must be a bare https:// Bee API origin (http only for localhost with NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP=1).",
      );
  }, [gateway]);
  const host = gateway === "unset" || gateway === "invalid" ? null : new URL(gateway).host;
  const [claim, setClaim] = useState<AuthorClaim | null>(null);
  const [claimFailed, setClaimFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // Held in a ref so a new callback from the parent never re-triggers the fetch below.
  const onVerifiedRef = useRef(onVerified);
  onVerifiedRef.current = onVerified;

  // A fetch in flight belongs to this file: cancel it when the notice goes away.
  useEffect(() => () => inFlight.current?.abort(), []);

  useEffect(() => {
    if (!reader || !uri || !host) return;
    let cancelled = false;
    setClaim(null);
    setClaimFailed(false);
    withTimeout(
      readAuthorClaim(reader, { fileAnchor: fileAnchorUID, lenses: lensAddresses, uri }),
      CLAIM_TIMEOUT_MS,
      "The fingerprint lookup timed out.",
    )
      .then(result => {
        if (!cancelled) setClaim(result);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        console.error("Swarm fingerprint lookup failed", e);
        setClaimFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [reader, fileAnchorUID, lensAddresses, uri, host, attempt]);

  /** `preview`: fetch, check, hand a match to the preview. `save`: an unchecked save the person asked for. */
  const run = useCallback(
    async (mode: "preview" | "save", current: AuthorClaim) => {
      if (inFlight.current || !uri) return;
      const controller = new AbortController();
      inFlight.current = controller;
      setBusy(true);
      setOutcome(null);
      try {
        const bytes = await fetchSwarmBytes(uri, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const outcome = outcomeOf(current, bytes);
        if (mode === "preview") {
          if (mirrorAction("swarm", outcome) === "show") onVerifiedRef.current(bytes);
          else
            setOutcome({
              tone: "error",
              text: `Not shown. The copy from ${host} doesn't match the publisher's fingerprint, so it may have been changed or damaged.`,
            });
          return;
        }
        // An unchecked save, as an inert attachment: never typed, previewed or opened here.
        const href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
        const a = document.createElement("a");
        a.href = href;
        a.download = safeDownloadName(fileName);
        document.body.appendChild(a);
        a.click();
        a.remove();
        // Some browsers read the blob after click() returns; give a large file time.
        setTimeout(() => URL.revokeObjectURL(href), 60_000);
        setOutcome({
          tone: "warning",
          text: "Saved without a check. Nothing confirms this is the file the publisher meant, so be careful opening it.",
        });
      } catch (e) {
        if (e instanceof SwarmDownloadCancelled || controller.signal.aborted) return;
        setOutcome({ tone: "error", text: e instanceof Error ? e.message : "The Swarm download failed." });
      } finally {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setBusy(false);
        }
      }
    },
    [uri, host, fileName],
  );

  // With a fingerprint to check against, load it like any other previewable file.
  useEffect(() => {
    if (claim?.kind === "claim" && host) void run("preview", claim);
  }, [claim, host, run]);

  const muted = dark ? "text-white/80" : "text-base-content/80";
  const failed = outcome?.tone === "error";

  let status: string;
  let action: "unchecked" | "retry-lookup" | "retry-fetch" | "reload" | null = null;
  if (!uri) {
    status =
      "It uses a private or unusual Swarm link that the Explorer can't open, so it can't be shown or downloaded.";
  } else if (!host) {
    status =
      gateway === "invalid"
        ? "This copy of the Explorer can't open Swarm files because of a setup problem."
        : "This copy of the Explorer isn't set up to open Swarm files.";
  } else if (claimFailed) {
    status = "Couldn't look up the publisher's fingerprint. Check your connection and try again.";
    action = "retry-lookup";
  } else if (!claim) {
    status = "Looking up the publisher's fingerprint…";
  } else if (claim.kind === "stale") {
    status = "This file's storage location changed or couldn't be confirmed. Reload it to get the current version.";
    action = "reload";
  } else if (claim.kind === "claim") {
    status = `The file is fetched from ${host} and checked against the fingerprint its publisher (${short(claim.attester)}) recorded. It's shown only if they match.`;
    if (failed && !busy) action = "retry-fetch";
  } else if (claim.kind === "no-claim") {
    status = `The publisher (${short(claim.attester)}) didn't record a fingerprint, so this file can't be checked and isn't shown.`;
    action = mirrorAction("swarm", "no-claim") === "save-unchecked-only" ? "unchecked" : null;
  } else {
    status = `The publisher (${short(claim.attester)}) recorded a fingerprint this Explorer can't read, so it won't open the file unchecked. Try another copy from the Mirrors list.`;
  }

  const onAction = () => {
    // A retry removes the button it was pressed on; keep focus on the status that will say what happens.
    if (action === "retry-lookup" || action === "retry-fetch") statusRef.current?.focus();
    if (action === "retry-lookup") setAttempt(n => n + 1);
    else if (action === "reload") onReload();
    else if (action === "retry-fetch" && claim) void run("preview", claim);
    else if (action === "unchecked" && claim) void run("save", claim);
  };

  const label = busy
    ? "Downloading…"
    : action === "unchecked"
      ? "Download without checking"
      : action === "reload"
        ? "Reload file"
        : "Try again";

  return (
    <div className={`mx-auto max-w-md text-left ${dark ? "text-white" : ""}`}>
      <span className={`badge badge-sm badge-outline mb-2 ${dark ? "text-white/80" : ""}`}>
        {TRANSPORT_LABELS.swarm}
      </span>
      <h4 className="font-semibold mb-1">This file is stored on Swarm</h4>
      <p className={`text-sm mb-3 ${muted} focus:outline-none`} role="status" ref={statusRef} tabIndex={-1}>
        {status}
      </p>
      {host && action === "unchecked" && (
        <p className={`text-xs mb-3 ${muted}`}>
          Downloading asks {host} for the file, so {host} can see which file you asked for and your IP address. Files
          over 16 MiB can&apos;t be downloaded.
        </p>
      )}
      {busy && action !== "unchecked" && (
        <span className="loading loading-spinner loading-sm" aria-hidden="true"></span>
      )}
      {action && (
        <button
          type="button"
          className={`btn btn-sm gap-1 ${action === "unchecked" ? "btn-outline btn-warning" : "btn-ghost"}`}
          aria-disabled={busy}
          aria-busy={busy}
          onClick={onAction}
        >
          {busy ? (
            <span className="loading loading-spinner loading-xs" aria-hidden="true"></span>
          ) : action === "unchecked" ? (
            <ArrowDownTrayIcon className="w-4 h-4" aria-hidden="true" />
          ) : null}
          {label}
        </button>
      )}
      {/* Always mounted so a later result is announced; only its contents change. */}
      <div role="status" aria-live="polite" className="mt-3">
        {outcome && (
          <div className={`${ALERT_CLASS[outcome.tone]} text-sm py-2`} role={failed ? "alert" : undefined}>
            {outcome.text}
          </div>
        )}
      </div>
      {uri && (
        <details className={`text-xs mt-3 ${muted}`}>
          <summary className="cursor-pointer">Swarm address</summary>
          <span className="font-mono break-all select-all">{uri}</span>
        </details>
      )}
    </div>
  );
};
