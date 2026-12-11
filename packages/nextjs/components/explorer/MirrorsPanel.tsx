"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ethers } from "ethers";
import { encodeDeployData, toHex, zeroHash } from "viem";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import { ArrowUpTrayIcon, LinkIcon, PlusIcon, TrashIcon } from "@heroicons/react/24/outline";
import { useDeployedContractInfo, useScaffoldReadContract, useScaffoldWriteContract } from "~~/hooks/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { GasRefusal, gasPolicyFor, mirrorUriGasProblem, onchainSizeProblem, policyGasFor } from "~~/lib/efs/gasPolicy";
import { deployedAddress } from "~~/lib/efs/sstore2";
import { EDGE_RESOLVER_ABI } from "~~/utils/efs/edgeResolver";
import { clearFetchFileContentCache } from "~~/utils/efs/fetchFileContent";
import { mirrorDisplay, mirrorWriteProblem, swarmGatewayUrl } from "~~/utils/efs/swarmDownload";
import {
  SWARM_TRANSPORT_MISSING,
  TRANSPORT_DISPLAY_ORDER,
  TRANSPORT_LABELS,
  detectTransport,
  isWritableTransport,
  resolveGatewayUrl,
} from "~~/utils/efs/transports";
import { ensureWalletChain, notification } from "~~/utils/scaffold-eth";

const MOCK_CHUNKED_FILE_ABI = [
  {
    inputs: [{ internalType: "address[]", name: "_chunks", type: "address[]" }],
    stateMutability: "nonpayable",
    type: "constructor",
  },
] as const;

const MOCK_CHUNKED_FILE_BYTECODE =
  "0x60806040523461013f57610274803803806100198161015a565b92833981019060208183031261013f578051906001600160401b03821161013f570181601f8201121561013f578051916001600160401b038311610144578260051b9160208061006a81860161015a565b80968152019382010191821161013f57602001915b81831061011f576000845b80518210156101115760009160018060a01b0360208260051b84010151168354680100000000000000008110156100fd57600181018086558110156100e957602085806001969752200190838060a01b0319825416179055019061008a565b634e487b7160e01b85526032600452602485fd5b634e487b7160e01b85526041600452602485fd5b60405160f490816101808239f35b82516001600160a01b038116810361013f5781526020928301920161007f565b600080fd5b634e487b7160e01b600052604160045260246000fd5b6040519190601f01601f191682016001600160401b038111838210176101445760405256fe6080806040526004361015601257600080fd5b60003560e01c9081632bfedae0146053575063f91f093714603257600080fd5b34604e576000366003190112604e576020600054604051908152f35b600080fd5b34604e576020366003190112604e576004359060005482101560a857600080527f290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563909101546001600160a01b03168152602090f35b634e487b7160e01b600052603260045260246000fdfea26469706673582212206ea2dc51d432b7722a3857f0e86c67aaa8fa760e9dee9a8bbd7f8fac66eade7f64736f6c634300081c0033";

interface MirrorItem {
  uid: string;
  transportDefinition: string;
  uri: string;
  attester: string;
  timestamp: bigint;
}

const FILE_VIEW_MIRRORS_ABI = [
  {
    inputs: [
      { internalType: "bytes32", name: "dataUID", type: "bytes32" },
      { internalType: "uint256", name: "start", type: "uint256" },
      { internalType: "uint256", name: "length", type: "uint256" },
    ],
    name: "getDataMirrorsAllAttesters",
    outputs: [
      {
        components: [
          { internalType: "bytes32", name: "uid", type: "bytes32" },
          { internalType: "bytes32", name: "transportDefinition", type: "bytes32" },
          { internalType: "string", name: "uri", type: "string" },
          { internalType: "address", name: "attester", type: "address" },
          { internalType: "uint64", name: "timestamp", type: "uint64" },
        ],
        internalType: "struct EFSFileView.MirrorItem[]",
        name: "",
        type: "tuple[]",
      },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

export const MirrorsPanel = ({
  fileAnchorUID,
  lensAddresses,
  onMirrorsChanged,
}: {
  fileAnchorUID: string;
  lensAddresses: string[];
  onMirrorsChanged?: () => void;
}) => {
  const [mirrors, setMirrors] = useState<MirrorItem[]>([]);
  const [dataUID, setDataUID] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isAddingMirror, setIsAddingMirror] = useState(false);
  const [addMode, setAddMode] = useState<"uri" | "upload">("uri");
  const [newUri, setNewUri] = useState("");
  const [fileToUpload, setFileToUpload] = useState<File | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [transportAnchors, setTransportAnchors] = useState<Record<string, string>>({});

  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { data: walletClient } = useWalletClient();
  const { address: connectedAddress } = useAccount();
  const { data: indexerInfo } = useDeployedContractInfo({ contractName: "Indexer" });
  const { data: fileViewInfo } = useDeployedContractInfo({ contractName: "EFSFileView" });
  const { data: edgeResolverInfo } = useDeployedContractInfo({ contractName: "EdgeResolver" });
  const { data: easInfo } = useDeployedContractInfo({ contractName: "EAS" });
  const { writeContractAsync: attest } = useScaffoldWriteContract({ contractName: "EAS" });

  const { data: dataSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "DATA_SCHEMA_UID",
  });
  const { data: mirrorSchemaUID } = useScaffoldReadContract({
    contractName: "Indexer",
    functionName: "MIRROR_SCHEMA_UID",
  });
  // Monotonic request ID to prevent stale async results from overwriting current state.
  const resolveIdRef = useRef(0);

  // Resolve DATA UID from file anchor via PIN query (cardinality 1, ADR-0041).
  // Each attester has at most one active PIN at the (fileAnchor, dataSchema) slot, so
  // `getActivePinTarget` returns the placed DATA in O(1) — no enumeration / timestamp scan needed.
  const resolveDataUID = useCallback(async () => {
    if (!publicClient || !edgeResolverInfo || !dataSchemaUID || !fileAnchorUID) return;

    const requestId = ++resolveIdRef.current;

    const attesters = lensAddresses.length > 0 ? lensAddresses : connectedAddress ? [connectedAddress] : [];
    if (attesters.length === 0) {
      setDataUID(null);
      return;
    }

    // First-attester-wins fallback (ADR-0031): walk the lens list in order; the first
    // attester with an active PIN at this slot supplies the DATA.
    for (const attester of attesters) {
      try {
        const target = (await publicClient.readContract({
          address: edgeResolverInfo.address as `0x${string}`,
          abi: EDGE_RESOLVER_ABI,
          functionName: "getActivePinTarget",
          args: [fileAnchorUID as `0x${string}`, attester as `0x${string}`, dataSchemaUID as `0x${string}`],
        })) as `0x${string}`;

        if (requestId !== resolveIdRef.current) return; // stale

        if (target && target !== zeroHash) {
          setDataUID(target);
          return;
        }
      } catch (e) {
        console.warn("Failed to resolve DATA PIN for attester", attester, e);
      }
    }
    // No active PIN found for any attester — clear stale value
    if (requestId === resolveIdRef.current) setDataUID(null);
  }, [publicClient, edgeResolverInfo, dataSchemaUID, fileAnchorUID, lensAddresses, connectedAddress]);

  // Monotonic request ID to prevent stale mirror fetch results from overwriting current state.
  const fetchMirrorsIdRef = useRef(0);

  // Fetch mirrors for the resolved DATA UID
  const fetchMirrors = useCallback(async () => {
    if (!dataUID || !publicClient || !fileViewInfo) {
      setMirrors([]);
      return;
    }
    const fetchId = ++fetchMirrorsIdRef.current;
    setIsLoading(true);
    try {
      const result = (await publicClient.readContract({
        address: fileViewInfo.address as `0x${string}`,
        abi: FILE_VIEW_MIRRORS_ABI,
        functionName: "getDataMirrorsAllAttesters",
        args: [dataUID as `0x${string}`, 0n, 50n],
      })) as readonly {
        uid: `0x${string}`;
        transportDefinition: `0x${string}`;
        uri: string;
        attester: `0x${string}`;
        timestamp: bigint;
      }[];

      if (fetchId !== fetchMirrorsIdRef.current) return; // stale
      setMirrors(
        result.map(m => ({
          uid: m.uid,
          transportDefinition: m.transportDefinition,
          uri: m.uri,
          attester: m.attester,
          timestamp: m.timestamp,
        })),
      );
    } catch (e) {
      console.error("Failed to fetch mirrors:", e);
    } finally {
      if (fetchId === fetchMirrorsIdRef.current) setIsLoading(false);
    }
  }, [dataUID, publicClient, fileViewInfo]);

  // Resolve transport anchor UIDs for labeling
  const resolveTransportAnchors = useCallback(async () => {
    if (!publicClient || !indexerInfo) return;
    try {
      const rootUID = (await publicClient.readContract({
        address: indexerInfo.address as `0x${string}`,
        abi: indexerInfo.abi,
        functionName: "rootAnchorUID",
      })) as `0x${string}`;
      const transportsUID = (await publicClient.readContract({
        address: indexerInfo.address as `0x${string}`,
        abi: indexerInfo.abi,
        functionName: "resolvePath",
        args: [rootUID, "transports"],
      })) as `0x${string}`;
      if (!transportsUID || transportsUID === zeroHash) return;

      const names = TRANSPORT_DISPLAY_ORDER;
      const results = await Promise.allSettled(
        names.map(name =>
          publicClient.readContract({
            address: indexerInfo.address as `0x${string}`,
            abi: indexerInfo.abi,
            functionName: "resolvePath",
            args: [transportsUID, name],
          }),
        ),
      );
      const anchors: Record<string, string> = {};
      results.forEach((result, i) => {
        if (result.status === "fulfilled") {
          const uid = result.value as `0x${string}`;
          if (uid && uid !== zeroHash) anchors[uid.toLowerCase()] = names[i];
        }
      });
      setTransportAnchors(anchors);
    } catch (e) {
      console.warn("Failed to resolve transport anchors:", e);
    }
  }, [publicClient, indexerInfo]);

  useEffect(() => {
    resolveDataUID();
  }, [resolveDataUID]);

  useEffect(() => {
    fetchMirrors();
  }, [fetchMirrors]);

  useEffect(() => {
    resolveTransportAnchors();
  }, [resolveTransportAnchors]);

  const resolveTransportAnchorUID = async (transportName: string): Promise<`0x${string}` | null> => {
    if (!indexerInfo || !publicClient) return null;
    try {
      const rootUID = (await publicClient.readContract({
        address: indexerInfo.address as `0x${string}`,
        abi: indexerInfo.abi,
        functionName: "rootAnchorUID",
      })) as `0x${string}`;
      const transportsUID = (await publicClient.readContract({
        address: indexerInfo.address as `0x${string}`,
        abi: indexerInfo.abi,
        functionName: "resolvePath",
        args: [rootUID, "transports"],
      })) as `0x${string}`;
      if (!transportsUID || transportsUID === zeroHash) return null;
      const uid = (await publicClient.readContract({
        address: indexerInfo.address as `0x${string}`,
        abi: indexerInfo.abi,
        functionName: "resolvePath",
        args: [transportsUID, transportName],
      })) as `0x${string}`;
      return uid && uid !== zeroHash ? uid : null;
    } catch {
      return null;
    }
  };

  /**
   * Create a MIRROR attestation referencing the DATA UID. Returns true if a tx was sent.
   * Pass `knownTransportAnchorUID` when the caller already resolved it (the upload does,
   * before it spends gas on storage).
   */
  const createMirrorAttestation = async (
    transportName: string,
    mirrorUri: string,
    knownTransportAnchorUID?: `0x${string}`,
  ): Promise<boolean> => {
    if (!mirrorSchemaUID || !dataUID) {
      notification.error("Mirror schema or DATA UID not available.");
      return false;
    }
    // One MIRROR cannot be split: a URI too long for this chain is refused before any read or write.
    const uriProblem = mirrorUriGasProblem(mirrorUri, gasPolicyFor(targetNetwork.id));
    if (uriProblem) {
      notification.error(uriProblem);
      return false;
    }
    const transportAnchorUID = knownTransportAnchorUID ?? (await resolveTransportAnchorUID(transportName));
    if (!transportAnchorUID) {
      notification.error(
        transportName === "swarm"
          ? SWARM_TRANSPORT_MISSING
          : `Transport anchor '/transports/${transportName}' not found.`,
      );
      return false;
    }
    const encodedMirror = ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "string"],
      [transportAnchorUID, mirrorUri],
    );
    const request = {
      schema: mirrorSchemaUID as `0x${string}`,
      data: {
        recipient: ethers.ZeroAddress as `0x${string}`,
        expirationTime: 0n,
        revocable: true,
        refUID: dataUID as `0x${string}`,
        data: encodedMirror as `0x${string}`,
        value: 0n,
      },
    };
    // On a chain with a gas policy the MIRROR goes out with an explicit gas limit, like
    // every other upload transaction (lib/efs/gasPolicy.ts).
    const policy = gasPolicyFor(targetNetwork.id);
    if (policy.maxTxGas !== undefined && (!easInfo || !publicClient)) {
      notification.error("EAS is not available on this network.");
      return false;
    }
    const gas = await policyGasFor({
      policy,
      what: "The mirror",
      estimate: () =>
        publicClient!.estimateContractGas({
          address: easInfo!.address,
          abi: easInfo!.abi,
          functionName: "attest",
          args: [request],
          account: walletClient?.account ?? connectedAddress,
        }),
    });
    const txHash = await attest({
      functionName: "attest",
      args: [request],
      ...(gas !== undefined ? { gas } : {}),
    });
    if (txHash && publicClient) {
      await publicClient.waitForTransactionReceipt({ hash: txHash });
    }
    return !!txHash;
  };

  const handleAddMirrorByUri = async () => {
    if (!dataUID || !newUri || !walletClient || !publicClient) return;
    setIsSubmitting(true);
    try {
      const detected = detectTransport(newUri);
      // `data:` is not a paste-able mirror target — inline bytes are created by the
      // upload path (which seeds them only when /transports/data exists). Reject here
      // too so a pasted data: URI can't attempt a MIRROR against the dormant anchor.
      if (!isWritableTransport(detected)) {
        notification.error(
          detected === "data"
            ? "Inline data: URIs aren't a mirror target — upload the file instead."
            : "Unrecognized URI scheme. Use web3://, ipfs://, ar://, https://, bzz:// or magnet:",
        );
        setIsSubmitting(false);
        return;
      }
      const problem = mirrorWriteProblem(newUri);
      if (problem) {
        notification.error(problem);
        setIsSubmitting(false);
        return;
      }
      const submitted = await createMirrorAttestation(detected, newUri);
      if (!submitted) return;
      clearFetchFileContentCache();
      onMirrorsChanged?.();
      notification.success(`${TRANSPORT_LABELS[detected as keyof typeof TRANSPORT_LABELS]} mirror added.`);
      setNewUri("");
      setIsAddingMirror(false);
      fetchMirrors();
    } catch (e) {
      console.error("Failed to add mirror:", e);
      notification.error(e instanceof GasRefusal ? e.message : "Failed to add mirror.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAddMirrorByUpload = async () => {
    if (!dataUID || !fileToUpload || !walletClient || !publicClient) return;
    if (!ensureWalletChain(walletClient, targetNetwork.id, targetNetwork.name)) return;
    setIsSubmitting(true);
    try {
      const fileArrayBuffer = await fileToUpload.arrayBuffer();
      const dataBytes = new Uint8Array(fileArrayBuffer);
      if (dataBytes.length === 0) {
        notification.error("Cannot upload an empty file.");
        return;
      }

      // Chunk size, chunk count and any gas ceiling are per chain (lib/efs/gasPolicy.ts).
      const policy = gasPolicyFor(targetNetwork.id);
      // The MIRROR's estimate needs EAS (createMirrorAttestation). Check it before any chunk
      // is deployed, so its absence can't strand chunks already sent.
      if (policy.maxTxGas !== undefined && !easInfo) {
        notification.error("EAS is not available on this network.");
        return;
      }
      const { chunkSize } = policy;
      const sizeProblem = onchainSizeProblem(dataBytes.length, policy);
      if (sizeProblem) {
        notification.error(sizeProblem);
        return;
      }
      const account = walletClient.account!;

      // Look up the transport first: a chain without it can't take the MIRROR, so find
      // that out before paying for any storage deploy.
      const onchainTransportUID = await resolveTransportAnchorUID("onchain");
      if (!onchainTransportUID) {
        notification.error("Transport anchor '/transports/onchain' not found. Nothing was deployed.");
        return;
      }

      // SSTORE2 chunking
      const totalChunks = Math.ceil(dataBytes.length / chunkSize) || 1;
      notification.info(
        `Uploading ${Math.round(dataBytes.length / 1024) || 1}KB in ${totalChunks} chunk${totalChunks > 1 ? "s" : ""} via SSTORE2...`,
      );
      const chunkBytecodes: `0x${string}`[] = [];
      for (let i = 0; i < dataBytes.length; i += chunkSize) {
        const chunk = dataBytes.slice(i, i + chunkSize);
        const chunkHex = toHex(chunk);
        const sizeTotal = chunk.length + 1;
        const sizeHex = sizeTotal.toString(16).padStart(4, "0");
        chunkBytecodes.push(`0x61${sizeHex}80600a3d393df300${chunkHex.slice(2)}`);
      }
      // Under a gas policy every chunk is estimated before the first is sent, so one that
      // cannot be sent stops the upload with nothing deployed (lib/efs/uploadOnchainFile.ts
      // does the same).
      const chunkGas: (bigint | undefined)[] = [];
      for (const [i, bytecode] of chunkBytecodes.entries()) {
        chunkGas.push(
          await policyGasFor({
            policy,
            what: `Chunk ${i + 1} of ${totalChunks}`,
            estimate: () => publicClient.estimateGas({ account, data: bytecode }),
          }),
        );
      }
      const chunkAddresses: string[] = [];

      for (const [i, bytecode] of chunkBytecodes.entries()) {
        const gas = chunkGas[i];
        const hash = await walletClient.sendTransaction({
          data: bytecode,
          account,
          // Pin to the selected chain: a mid-upload wallet switch must fail loudly here
          // rather than deploy chunks on another chain while the DATA UID, receipt waits,
          // and final MIRROR attestation stay scoped to targetNetwork.id.
          chain: targetNetwork,
          ...(gas !== undefined ? { gas } : {}),
        });
        const chunkReceipt = await publicClient.waitForTransactionReceipt({ hash });
        chunkAddresses.push(deployedAddress(chunkReceipt, `Chunk ${chunkAddresses.length + 1} of ${totalChunks}`));
        notification.info(`Deployed chunk ${chunkAddresses.length} of ${totalChunks}...`);
      }

      notification.info("Deploying chunk manager...");
      const deployData = encodeDeployData({
        abi: MOCK_CHUNKED_FILE_ABI,
        bytecode: MOCK_CHUNKED_FILE_BYTECODE as `0x${string}`,
        args: [chunkAddresses as readonly `0x${string}`[]],
      });
      const managerGas = await policyGasFor({
        policy,
        what: "The chunk manager",
        estimate: () => publicClient.estimateGas({ account, data: deployData }),
      });
      const managerHash = await walletClient.sendTransaction({
        data: deployData,
        account,
        chain: targetNetwork,
        ...(managerGas !== undefined ? { gas: managerGas } : {}),
      });
      const managerReceipt = await publicClient.waitForTransactionReceipt({ hash: managerHash });
      const managerAddress = deployedAddress(managerReceipt, "Chunk manager");

      const mirrorUri = `web3://${managerAddress}:${targetNetwork.id}`;
      const submitted = await createMirrorAttestation("onchain", mirrorUri, onchainTransportUID);
      if (!submitted) return;

      clearFetchFileContentCache();
      onMirrorsChanged?.();
      notification.success("On-chain mirror added.");
      setFileToUpload(null);
      setIsAddingMirror(false);
      fetchMirrors();
    } catch (e) {
      console.error("Failed to upload on-chain mirror:", e);
      // A gas refusal is already written for the person; any other error shows its first
      // line (a reverted deploy names itself), and the full error is in the console.
      if (e instanceof GasRefusal) {
        notification.error(e.message);
      } else {
        const why = e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : "";
        notification.error(why ? `Failed to upload: ${why}` : "Failed to upload. See console.");
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRevokeMirror = async (mirrorUID: string) => {
    if (!mirrorSchemaUID || !publicClient) return;
    setIsSubmitting(true);
    try {
      const txHash = await attest({
        functionName: "revoke",
        args: [{ schema: mirrorSchemaUID as `0x${string}`, data: { uid: mirrorUID as `0x${string}`, value: 0n } }],
      });
      if (txHash) {
        await publicClient.waitForTransactionReceipt({ hash: txHash });
        clearFetchFileContentCache();
        onMirrorsChanged?.();
        notification.success("Mirror removed.");
        fetchMirrors();
      }
    } catch (e) {
      console.error("Failed to revoke mirror:", e);
      notification.error("Failed to remove mirror.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const getTransportLabel = (defUID: string) => {
    const name = transportAnchors[defUID.toLowerCase()];
    if (name) return TRANSPORT_LABELS[name as keyof typeof TRANSPORT_LABELS] || name;
    return defUID.slice(0, 10) + "...";
  };

  if (!dataUID && !isLoading) {
    return null;
  }

  return (
    <div className="px-4 py-2 border-t border-base-300 shrink-0">
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-semibold text-base-content/70">
          Mirrors {mirrors.length > 0 && `(${mirrors.length})`}
        </span>
        {dataUID && (
          <button
            className="btn btn-ghost btn-xs gap-1"
            onClick={() => setIsAddingMirror(!isAddingMirror)}
            title="Add mirror"
          >
            <PlusIcon className="w-3 h-3" />
            Add
          </button>
        )}
      </div>

      {isLoading ? (
        <span className="loading loading-spinner loading-xs"></span>
      ) : (
        <div className="flex flex-col gap-1">
          {mirrors.map(m => {
            // ADR-0056: mirror URIs are attester-controlled arbitrary bytes (any scheme). NEVER make the
            // raw URI a live link — only a RESOLVED http(s) gateway URL is clickable, so javascript:/data:
            // and other active-content schemes render as inert text and can't be navigated. The raw URI is
            // still shown (truncated, in title) for inspection. Render/scheme safety is the client's job.
            // This all-attester discovery list never offers a Swarm download: the download lives in the
            // preview, bound to the router's lens-scoped choice. A bzz:// row is labelled Swarm whatever
            // transport anchor it was filed under.
            const shown = mirrorDisplay(m.uri);
            const label = shown.label;
            // A public Swarm root links to the build's gateway: a convenience copy, not the checked preview.
            // Never for a plain-http (local) Bee: /bzz/ shares the node's API origin, so a publisher's
            // HTML opened there would run same-origin with that node's API.
            const swarmLink = shown.swarm && !shown.hidden ? swarmGatewayUrl(m.uri) : null;
            const swarmHref = swarmLink?.startsWith("https://") ? swarmLink : null;
            const gwUrl = shown.hidden ? null : shown.swarm ? swarmHref : resolveGatewayUrl(m.uri);
            const safeHref = gwUrl && /^https?:\/\//i.test(gwUrl) ? gwUrl : null;
            return (
              <div key={m.uid} className="flex items-center gap-1.5 text-xs group">
                <span className="badge badge-xs badge-outline shrink-0">
                  {shown.swarm ? TRANSPORT_LABELS.swarm : getTransportLabel(m.transportDefinition)}
                </span>
                {safeHref ? (
                  <a
                    href={safeHref}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="truncate text-primary hover:underline"
                    title={swarmHref ? `Opens an unverified copy on ${new URL(swarmHref).host}` : label}
                  >
                    {label}
                    {swarmHref && <span className="sr-only"> (opens an unverified copy)</span>}
                  </a>
                ) : (
                  <span className="truncate text-base-content/50" title={label}>
                    {label}
                  </span>
                )}
                {connectedAddress && m.attester.toLowerCase() === connectedAddress.toLowerCase() && (
                  <button
                    className="btn btn-ghost btn-xs btn-circle opacity-0 group-hover:opacity-100 shrink-0"
                    onClick={() => handleRevokeMirror(m.uid)}
                    disabled={isSubmitting}
                    title="Remove mirror"
                  >
                    <TrashIcon className="w-3 h-3 text-error" />
                  </button>
                )}
              </div>
            );
          })}
          {mirrors.length === 0 && !isLoading && <span className="text-xs text-base-content/40">No mirrors found</span>}
        </div>
      )}

      {isAddingMirror && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="tabs tabs-xs tabs-bordered">
            <button className={`tab ${addMode === "uri" ? "tab-active" : ""}`} onClick={() => setAddMode("uri")}>
              <LinkIcon className="w-3 h-3 mr-1" /> Paste URI
            </button>
            <button className={`tab ${addMode === "upload" ? "tab-active" : ""}`} onClick={() => setAddMode("upload")}>
              <ArrowUpTrayIcon className="w-3 h-3 mr-1" /> Upload File
            </button>
          </div>

          {addMode === "uri" ? (
            <>
              <input
                type="text"
                placeholder="ipfs://Qm..., ar://..., https://..."
                className="input input-bordered input-xs w-full"
                value={newUri}
                onChange={e => setNewUri(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter" && newUri) handleAddMirrorByUri();
                  if (e.key === "Escape") setIsAddingMirror(false);
                }}
                autoFocus
              />
              {newUri && (
                <span className="text-xs text-base-content/40">
                  Transport: {TRANSPORT_LABELS[detectTransport(newUri)]}
                </span>
              )}
            </>
          ) : (
            <input
              type="file"
              className="file-input file-input-bordered file-input-xs w-full"
              onChange={e => {
                setFileToUpload(e.target.files?.[0] || null);
              }}
            />
          )}

          <div className="flex gap-1 justify-end">
            <button
              className="btn btn-ghost btn-xs"
              onClick={() => {
                setIsAddingMirror(false);
                setFileToUpload(null);
                setNewUri("");
              }}
            >
              Cancel
            </button>
            <button
              className="btn btn-primary btn-xs"
              onClick={addMode === "uri" ? handleAddMirrorByUri : handleAddMirrorByUpload}
              disabled={(addMode === "uri" ? !newUri : !fileToUpload) || isSubmitting}
            >
              {isSubmitting ? "Adding..." : addMode === "uri" ? "Add Mirror" : "Upload & Add Mirror"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
