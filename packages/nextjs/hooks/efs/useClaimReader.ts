import { useMemo } from "react";
import { type Abi, decodeAbiParameters, parseAbiParameters } from "viem";
import { usePublicClient } from "wagmi";
import { useDeployedContractInfo, useScaffoldReadContract } from "~~/hooks/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { EDGE_RESOLVER_ABI } from "~~/utils/efs/edgeResolver";
import type { ClaimReader } from "~~/utils/efs/swarmDownload";

/**
 * The chain reads `readAuthorClaim` needs, bound to the current network's contracts, or null
 * until they have loaded. Stable across renders while the contracts don't change.
 */
export function useClaimReader(): ClaimReader | null {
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

  return useMemo<ClaimReader | null>(() => {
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
}

/** Races a promise against a timeout, so a hung RPC never leaves the UI checking forever. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
