/**
 * The deployment record a browser deploy writes and the Networks page reads (ADR-0072).
 * Contract names match `deployedContracts.ts` ("Indexer" is the EFSIndexer proxy), so a record
 * can be dropped into the merged contracts map with main's ABIs.
 */
import type { Address, DeployPlan } from "./plan";
import { getAddress, isAddress } from "viem";

export const RECORD_CONTRACTS = [
  "Indexer",
  "EdgeResolver",
  "MirrorResolver",
  "ListResolver",
  "ListEntryResolver",
  "AliasResolver",
  "WhiteoutResolver",
  "SystemAccount",
  "EFSFileView",
  "EFSRouter",
  "ListReader",
] as const;

export type RecordContract = (typeof RECORD_CONTRACTS)[number];

export interface V1DeploymentRecord {
  format: "efs-v1-deployment/1";
  chainId: number;
  /** The throwaway key that deployed it. It also wrote the demo content, so it is that content's lens. */
  deployer: Address;
  eas: Address;
  schemaRegistry: Address;
  contracts: Record<RecordContract, Address>;
  /** "renounce": every owner is the zero address. */
  ownership: "renounce" | "keep";
  demoContent: boolean;
  /** Every transaction the deploy key sent, in nonce order: the provenance proof (provenance.ts). */
  txs?: `0x${string}`[];
}

export function recordFromPlan(
  plan: DeployPlan,
  opts: { ownership: "renounce" | "keep"; demoContent: boolean; txs?: `0x${string}`[] },
): V1DeploymentRecord {
  const p = plan.proxies;
  return {
    format: "efs-v1-deployment/1",
    chainId: plan.chainId,
    deployer: plan.deployer,
    eas: plan.eas,
    schemaRegistry: plan.schemaRegistry,
    contracts: {
      Indexer: p.EFSIndexer,
      EdgeResolver: p.EdgeResolver,
      MirrorResolver: p.MirrorResolver,
      ListResolver: p.ListResolver,
      ListEntryResolver: p.ListEntryResolver,
      AliasResolver: p.AliasResolver,
      WhiteoutResolver: p.WhiteoutResolver,
      SystemAccount: p.SystemAccount,
      EFSFileView: plan.views.EFSFileView,
      EFSRouter: plan.views.EFSRouter,
      ListReader: plan.views.ListReader,
    },
    ownership: opts.ownership,
    demoContent: opts.demoContent,
    ...(opts.txs ? { txs: [...opts.txs] } : {}),
  };
}

/** Parse untrusted JSON (a pasted or loaded record). Returns the record or a reason it was refused. */
export function parseRecord(json: unknown): { record: V1DeploymentRecord } | { error: string } {
  if (typeof json !== "object" || json === null) return { error: "Not a JSON object." };
  const r = json as Record<string, unknown>;
  if (r.format !== "efs-v1-deployment/1") return { error: 'The "format" field must be "efs-v1-deployment/1".' };
  if (typeof r.chainId !== "number" || !Number.isSafeInteger(r.chainId) || r.chainId <= 0) {
    return { error: "chainId must be a positive whole number." };
  }
  const addr = (v: unknown, name: string): Address | string => {
    if (typeof v !== "string" || !isAddress(v, { strict: false })) return `${name} is not an address.`;
    return getAddress(v);
  };
  const out: Partial<V1DeploymentRecord> = { format: "efs-v1-deployment/1", chainId: r.chainId };
  for (const k of ["deployer", "eas", "schemaRegistry"] as const) {
    const a = addr(r[k], k);
    if (!a.startsWith("0x")) return { error: a };
    out[k] = a as Address;
  }
  const c = r.contracts as Record<string, unknown> | undefined;
  if (typeof c !== "object" || c === null) return { error: "contracts is missing." };
  const contracts = {} as Record<RecordContract, Address>;
  for (const k of RECORD_CONTRACTS) {
    const a = addr(c[k], `contracts.${k}`);
    if (!a.startsWith("0x")) return { error: a };
    contracts[k] = a as Address;
  }
  out.contracts = contracts;
  out.ownership = r.ownership === "renounce" ? "renounce" : "keep";
  out.demoContent = r.demoContent === true;
  if (r.txs !== undefined) {
    if (
      !Array.isArray(r.txs) ||
      r.txs.length > 1000 ||
      !r.txs.every(t => typeof t === "string" && /^0x[0-9a-fA-F]{64}$/.test(t))
    ) {
      return { error: "txs must be a list of transaction hashes." };
    }
    out.txs = r.txs as `0x${string}`[];
  }
  return { record: out as V1DeploymentRecord };
}
