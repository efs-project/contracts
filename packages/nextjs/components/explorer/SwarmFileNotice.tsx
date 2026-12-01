"use client";

import { useEffect, useMemo, useState } from "react";
import { type Abi, decodeAbiParameters, parseAbiParameters } from "viem";
import { usePublicClient } from "wagmi";
import { ArrowDownTrayIcon } from "@heroicons/react/24/outline";
import { useDeployedContractInfo, useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { EDGE_RESOLVER_ABI } from "~~/utils/efs/edgeResolver";
import {
  type SwarmClaim,
  type SwarmClaimReader,
  checkSwarmBytes,
  fetchSwarmBytes,
  readSwarmClaim,
  swarmGatewayOrigin,
} from "~~/utils/efs/swarmDownload";
import { TRANSPORT_LABELS } from "~~/utils/efs/transports";
import { safeDownloadName } from "~~/utils/markdown/downloadName";

type Outcome = { tone: "ok" | "warn" | "error"; text: string } | null;

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/**
 * Shown in place of a preview when the router served the file from a public Swarm root.
 * The Explorer never previews Swarm bytes; it offers an explicit download through the
 * build's Bee gateway, checked against the winning author's `contentHash` when they recorded one.
 */
export const SwarmFileNotice = ({
  uri,
  fileAnchorUID,
  lensAddresses,
  fileName,
  dark = false,
}: {
  uri: string;
  fileAnchorUID: string;
  lensAddresses: string[];
  fileName: string;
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

  const gateway = swarmGatewayOrigin();
  const [claim, setClaim] = useState<SwarmClaim | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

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
          // An undecodable value is not a claim this Explorer can check.
        }
        return { schema: att.schema, value };
      },
    };
  }, [publicClient, indexerInfo, fileViewInfo, edgeResolverInfo, easInfo, dataSchema, propertySchema, mirrorSchema]);

  useEffect(() => {
    if (!reader) return;
    let cancelled = false;
    setClaim(null);
    setClaimError(null);
    setOutcome(null);
    readSwarmClaim(reader, { fileAnchor: fileAnchorUID, lenses: lensAddresses, uri })
      .then(result => !cancelled && setClaim(result))
      .catch((e: unknown) => !cancelled && setClaimError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [reader, fileAnchorUID, lensAddresses, uri, attempt]);

  const download = async () => {
    if (!claim || claim.kind === "stale") return;
    setDownloading(true);
    setOutcome(null);
    try {
      const bytes = await fetchSwarmBytes(uri);
      const check = checkSwarmBytes(bytes, claim);
      if (check === "mismatch") {
        setOutcome({
          tone: "error",
          text: "The gateway's bytes don't match the author's hash, so nothing was saved.",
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
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      setOutcome(
        check === "verified"
          ? { tone: "ok", text: "Saved. The bytes match the author's hash." }
          : { tone: "warn", text: "Saved without a check." },
      );
    } catch (e) {
      setOutcome({ tone: "error", text: e instanceof Error ? e.message : "The Swarm download failed." });
    } finally {
      setDownloading(false);
    }
  };

  const muted = dark ? "text-white/70" : "text-base-content/70";
  const faint = dark ? "text-white/50" : "text-base-content/50";
  const host = gateway ? new URL(gateway).host : null;

  let status: string;
  let canDownload = false;
  if (!gateway) {
    status = "This copy of the Explorer has no Swarm gateway set, so it can't download the file.";
  } else if (claimError) {
    status = `Couldn't read the author's hash: ${claimError}`;
  } else if (!claim) {
    status = "Checking whether the author recorded a hash…";
  } else if (claim.kind === "stale") {
    status = "This file changed while you were looking at it. Open it again to get the current version.";
  } else if (claim.kind === "claim") {
    status = `The download is checked against the hash ${short(claim.attester)} recorded before it's saved.`;
    canDownload = true;
  } else {
    status =
      claim.kind === "no-claim"
        ? `${short(claim.attester)} recorded no hash for this file, so the download can't be checked.`
        : `${short(claim.attester)} recorded a hash in a form this Explorer can't check, so the download can't be checked.`;
    canDownload = true;
  }

  return (
    <div className={`mx-auto max-w-md text-center ${dark ? "text-white" : ""}`}>
      <span className={`badge badge-sm badge-outline mb-2 ${dark ? "text-white/80" : ""}`}>
        {TRANSPORT_LABELS.swarm}
      </span>
      <p className="font-semibold mb-1">This file is stored on Swarm</p>
      <p className={`text-sm mb-1 ${muted}`}>The Explorer doesn&apos;t preview Swarm files. You can download it.</p>
      <p className={`text-sm mb-3 ${muted}`} role="status">
        {status}
      </p>
      {gateway && (claimError || claim?.kind === "stale") && (
        <button type="button" className="btn btn-sm btn-ghost mb-2" onClick={() => setAttempt(n => n + 1)}>
          Check again
        </button>
      )}
      {canDownload && claim && (
        <button
          type="button"
          className="btn btn-sm btn-primary gap-1"
          disabled={downloading}
          onClick={() => void download()}
        >
          {downloading ? (
            <span className="loading loading-spinner loading-xs" aria-hidden="true"></span>
          ) : (
            <ArrowDownTrayIcon className="w-4 h-4" aria-hidden="true" />
          )}
          {claim.kind === "claim" ? "Download" : "Download unchecked"}
        </button>
      )}
      {outcome && (
        <p
          className={`text-sm mt-2 ${
            outcome.tone === "error" ? "text-error" : outcome.tone === "warn" ? "text-warning" : "text-success"
          }`}
          role={outcome.tone === "error" ? "alert" : "status"}
        >
          {outcome.text}
        </p>
      )}
      <p className={`text-xs mt-3 break-all ${faint}`}>
        {host ? `Downloads go through ${host}, which can see the request. ` : ""}
        Up to 16 MiB. Locator: <span className="font-mono">{uri}</span>
      </p>
    </div>
  );
};
