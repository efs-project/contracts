"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { type Abi, decodeAbiParameters, parseAbiParameters } from "viem";
import { usePublicClient } from "wagmi";
import { ArrowDownTrayIcon } from "@heroicons/react/24/outline";
import { useDeployedContractInfo, useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { EDGE_RESOLVER_ABI } from "~~/utils/efs/edgeResolver";
import {
  type SwarmClaim,
  type SwarmClaimReader,
  SwarmDownloadCancelled,
  checkSwarmBytes,
  fetchSwarmBytes,
  readSwarmClaim,
  swarmGatewayStatus,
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
 * Shown in place of a preview when the router served the file from Swarm. The Explorer never
 * previews Swarm bytes: it offers an explicit download through the build's Bee gateway, checked
 * against the winning author's `contentHash` ("fingerprint" in the copy). Render it with a `key`
 * per file so a new file never inherits the previous file's check or download.
 */
export const SwarmFileNotice = ({
  uri,
  fileAnchorUID,
  lensAddresses,
  fileName,
  onReload,
  dark = false,
}: {
  /** The router's public Swarm root, or null for a Swarm link the Explorer can't open. */
  uri: string | null;
  fileAnchorUID: string;
  lensAddresses: string[];
  fileName: string;
  /** Re-read the file through the router (the check found the router's choice out of date). */
  onReload: () => void;
  /** The fullscreen viewer has a dark backdrop. */
  dark?: boolean;
}) => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: indexerInfo } = useDeployedContractInfo({ contractName: "Indexer" });
  const { data: fileViewInfo } = useDeployedContractInfo({ contractName: "EFSFileView" });
  const { data: edgeResolverInfo } = useDeployedContractInfo({ contractName: "EdgeResolver" });
  const { data: easInfo } = useDeployedContractInfo({ contractName: "EAS" });
  const { data: dataSchema } = useScaffoldReadContract({ contractName: "Indexer", functionName: "DATA_SCHEMA_UID" });
  const { data: propertySchema } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "PROPERTY_SCHEMA_UID",
  });
  const { data: mirrorSchema } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "MIRROR_SCHEMA_UID",
  });

  const gateway = swarmGatewayStatus();
  const host = gateway === "unset" || gateway === "invalid" ? null : new URL(gateway).host;
  const [claim, setClaim] = useState<SwarmClaim | null>(null);
  const [claimFailed, setClaimFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  // A download in flight belongs to this file: cancel it when the notice goes away.
  useEffect(() => () => inFlight.current?.abort(), []);

  const reader = useMemo<SwarmClaimReader | null>(() => {
    if (!publicClient || !indexerInfo || !fileViewInfo || !edgeResolverInfo || !easInfo) return null;
    if (!dataSchema || !propertySchema || !mirrorSchema) return null;
    const read = (address: string, abi: Abi, functionName: string, args: readonly unknown[]) =>
      publicClient.readContract({ address: address as `0x${string}`, abi, functionName, args });
    return {
      dataSchema,
      propertySchema,
      pinTarget: async (anchor, attester, schema) =>
        (await read(edgeResolverInfo.address, EDGE_RESOLVER_ABI as Abi, "getActivePinTarget", [
          anchor,
          attester,
          schema,
        ])) as string,
      resolveAnchor: async (parent, name, schema) =>
        (await read(indexerInfo.address, indexerInfo.abi as Abi, "resolveAnchor", [parent, name, schema])) as string,
      mirrorCount: async (dataUID, attester) =>
        Number(
          (await read(indexerInfo.address, indexerInfo.abi as Abi, "getReferencingBySchemaAndAttesterCount", [
            dataUID,
            mirrorSchema,
            attester,
          ])) as bigint,
        ),
      lensMirrorUris: async (dataUID, attester, start, length) =>
        (
          (await read(fileViewInfo.address, fileViewInfo.abi as Abi, "getDataMirrors", [
            dataUID,
            attester,
            BigInt(start),
            BigInt(length),
          ])) as readonly { uri: string }[]
        ).map(m => m.uri),
      property: async uid => {
        const att = (await read(easInfo.address, easInfo.abi as Abi, "getAttestation", [uid])) as {
          schema: string;
          data: `0x${string}`;
        };
        let value = "";
        try {
          [value] = decodeAbiParameters(parseAbiParameters("string value"), att.data);
        } catch {
          // An undecodable value is not a claim this Explorer can read.
        }
        return { schema: att.schema, value };
      },
    };
  }, [publicClient, indexerInfo, fileViewInfo, edgeResolverInfo, easInfo, dataSchema, propertySchema, mirrorSchema]);

  useEffect(() => {
    if (!reader || !uri || !host) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setClaim(null);
    setClaimFailed(false);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The fingerprint lookup timed out.")), CLAIM_TIMEOUT_MS);
    });
    Promise.race([readSwarmClaim(reader, { fileAnchor: fileAnchorUID, lenses: lensAddresses, uri }), timeout])
      .then(result => {
        if (!cancelled) setClaim(result);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        console.error("Swarm fingerprint lookup failed", e);
        setClaimFailed(true);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [reader, fileAnchorUID, lensAddresses, uri, host, attempt]);

  const download = async () => {
    if (inFlight.current || !uri || !claim || (claim.kind !== "claim" && claim.kind !== "no-claim")) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setDownloading(true);
    setOutcome(null);
    try {
      const bytes = await fetchSwarmBytes(uri, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const check = checkSwarmBytes(bytes, claim);
      if (check === "mismatch") {
        setOutcome({
          tone: "error",
          text: "Not saved. The downloaded file doesn't match the publisher's fingerprint.",
        });
        return;
      }
      // Saved as an inert attachment: the gateway's bytes are never typed, previewed or opened here.
      const href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const a = document.createElement("a");
      a.href = href;
      a.download = safeDownloadName(fileName);
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Some browsers read the blob after click() returns; give a large file time.
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
      setOutcome(
        check === "verified"
          ? {
              tone: "success",
              text: "Saved. It matches the publisher's fingerprint, so it's the file they published. That doesn't mean it's safe to open.",
            }
          : {
              tone: "warning",
              text: "Saved without a check. Nothing confirms this is the file the publisher meant, so be careful opening it.",
            },
      );
    } catch (e) {
      if (e instanceof SwarmDownloadCancelled || controller.signal.aborted) return;
      setOutcome({ tone: "error", text: e instanceof Error ? e.message : "The Swarm download failed." });
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setDownloading(false);
      }
    }
  };

  const muted = dark ? "text-white/80" : "text-base-content/80";

  let status: string;
  let action: "download" | "unchecked" | "retry" | "reload" | null = null;
  if (!uri) {
    status = "It uses a private or unusual Swarm link that the Explorer can't open, so it can't be downloaded here.";
  } else if (!host) {
    status =
      gateway === "invalid"
        ? "This copy of the Explorer has its Swarm download server set up wrongly, so it can't download Swarm files."
        : "This copy of the Explorer isn't set up to download Swarm files.";
  } else if (claimFailed) {
    status = "Couldn't look up the publisher's fingerprint. Check your connection and try again.";
    action = "retry";
  } else if (!claim) {
    status = "Looking up the publisher's fingerprint…";
  } else if (claim.kind === "stale") {
    status = "This file's storage location changed or couldn't be confirmed. Reload it to get the current version.";
    action = "reload";
  } else if (claim.kind === "claim") {
    status = `When you download it, the file is checked against the fingerprint its publisher (${short(claim.attester)}) recorded. It's saved only if they match.`;
    action = "download";
  } else if (claim.kind === "no-claim") {
    status = `The publisher (${short(claim.attester)}) didn't record a fingerprint, so this download can't be checked.`;
    action = "unchecked";
  } else {
    status = `The publisher (${short(claim.attester)}) recorded a fingerprint this Explorer can't read, so it won't download the file unchecked.`;
  }

  const onAction = () => {
    if (action === "retry") setAttempt(n => n + 1);
    else if (action === "reload") onReload();
    else void download();
  };

  const label = downloading
    ? "Downloading…"
    : action === "download"
      ? "Download"
      : action === "unchecked"
        ? "Download without checking"
        : action === "retry"
          ? "Try again"
          : "Reload file";

  return (
    <div className={`mx-auto max-w-md text-left ${dark ? "text-white" : ""}`}>
      <span className={`badge badge-sm badge-outline mb-2 ${dark ? "text-white/80" : ""}`}>
        {TRANSPORT_LABELS.swarm}
      </span>
      <h4 className="font-semibold mb-1">This file is stored on Swarm</h4>
      <p className={`text-sm mb-2 ${muted}`}>The Explorer doesn&apos;t preview Swarm files.</p>
      <p className={`text-sm mb-3 ${muted}`} role="status">
        {status}
      </p>
      {host && (action === "download" || action === "unchecked") && (
        <p className={`text-xs mb-3 ${muted}`}>
          Downloading asks {host} for the file, so {host} can see which file you asked for and your IP address. Files
          over 16 MiB can&apos;t be downloaded.
        </p>
      )}
      {action && (
        <button
          type="button"
          className={`btn btn-sm gap-1 ${
            action === "download" ? "btn-primary" : action === "unchecked" ? "btn-outline btn-warning" : "btn-ghost"
          }`}
          aria-disabled={downloading}
          aria-busy={downloading}
          onClick={onAction}
        >
          {downloading ? (
            <span className="loading loading-spinner loading-xs" aria-hidden="true"></span>
          ) : action === "download" || action === "unchecked" ? (
            <ArrowDownTrayIcon className="w-4 h-4" aria-hidden="true" />
          ) : null}
          {label}
        </button>
      )}
      {/* Always mounted so a later result is announced; only its contents change. */}
      <div role="status" aria-live="polite" className="mt-3">
        {outcome && (
          <div
            className={`${ALERT_CLASS[outcome.tone]} text-sm py-2`}
            role={outcome.tone === "error" ? "alert" : undefined}
          >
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
