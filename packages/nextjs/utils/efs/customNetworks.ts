/**
 * Networks a visitor adds in the Explorer itself (Settings → Networks, ADR-0072), so EFS v1 can be
 * browsed on any EVM chain without rebuilding the app. Stored in this browser's localStorage only.
 *
 * A custom network is an RPC URL plus a v1 deployment record (lib/v1deploy/record.ts). The record's
 * addresses are added to the merged contracts map with main's ABIs (utils/scaffold-eth/contract.ts),
 * and the chain is added to the network list (scaffold.config.ts), both when the app loads. Adding or
 * removing one reloads the page.
 *
 * Built-in chain ids can't be overridden: a record for Sepolia can't replace the real Sepolia
 * addresses.
 */
import type { Chain } from "viem";
import * as chains from "viem/chains";
import { type V1DeploymentRecord, parseRecord } from "~~/lib/v1deploy/record";

export const CUSTOM_NETWORKS_KEY = "efs.v1.customNetworks";

export interface CustomNetwork {
  chainId: number;
  name: string;
  rpcUrl: string;
  currencySymbol: string;
  blockExplorerUrl?: string;
  record: V1DeploymentRecord;
  /** Extra default lenses: only ever the record's deployer, which wrote the demo content. A pasted
   * setup can't add others. Shown on the network's card. */
  lenses: `0x${string}`[];
}

/** Chain ids the build itself serves; a custom network may not reuse one. */
export const RESERVED_CHAIN_IDS: ReadonlySet<number> = new Set([1, 11155111, 26001993, 31337, 5234, 14853]);

export function validateRpcUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "The RPC URL isn't a valid URL.";
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    return "The RPC URL must use https:// (plain http:// only for localhost).";
  }
  if (u.username || u.password) return "Put no username or password in the RPC URL.";
  return undefined;
}

export function validateCustomNetwork(n: unknown): { network: CustomNetwork } | { error: string } {
  if (typeof n !== "object" || n === null) return { error: "Not an object." };
  const v = n as Record<string, unknown>;
  const parsed = parseRecord(v.record);
  if ("error" in parsed) return { error: parsed.error };
  const chainId = parsed.record.chainId;
  if (RESERVED_CHAIN_IDS.has(chainId)) return { error: `Chain ${chainId} is built in and can't be replaced.` };
  if (typeof v.rpcUrl !== "string") return { error: "The RPC URL is missing." };
  const rpcError = validateRpcUrl(v.rpcUrl);
  if (rpcError) return { error: rpcError };
  const name = typeof v.name === "string" && v.name.trim() ? v.name.trim().slice(0, 60) : `Chain ${chainId}`;
  const currencySymbol =
    typeof v.currencySymbol === "string" && /^[A-Za-z0-9.]{1,10}$/.test(v.currencySymbol.trim())
      ? v.currencySymbol.trim()
      : "ETH";
  let blockExplorerUrl: string | undefined;
  if (typeof v.blockExplorerUrl === "string" && v.blockExplorerUrl.trim()) {
    try {
      const u = new URL(v.blockExplorerUrl.trim());
      if (u.protocol === "https:") blockExplorerUrl = u.origin + u.pathname.replace(/\/$/, "");
    } catch {
      // ignored: the explorer link is optional
    }
  }
  // Both the import and deployment pages require a proven history for the deployer's lens.
  const deployer = parsed.record.deployer.toLowerCase();
  const lenses =
    Array.isArray(v.lenses) && v.lenses.length === 1 && String(v.lenses[0]).toLowerCase() === deployer
      ? [parsed.record.deployer]
      : [];
  return {
    network: {
      chainId,
      name,
      rpcUrl: v.rpcUrl.trim(),
      currencySymbol,
      blockExplorerUrl,
      record: parsed.record,
      lenses,
    },
  };
}

/** Every valid stored network. Invalid or duplicate entries are skipped, never thrown. */
export function loadCustomNetworks(): CustomNetwork[] {
  if (typeof window === "undefined") return [];
  let raw: unknown;
  try {
    raw = JSON.parse(window.localStorage.getItem(CUSTOM_NETWORKS_KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: CustomNetwork[] = [];
  for (const entry of raw) {
    const r = validateCustomNetwork(entry);
    if ("network" in r && !seen.has(r.network.chainId)) {
      seen.add(r.network.chainId);
      out.push(r.network);
    }
  }
  return out;
}

/**
 * Every stored entry as it is, valid today or not. Writers keep the ones they don't touch, so a
 * stricter rule in a later build never erases a saved network (which may hold the only copy of a
 * deploy's transaction list).
 */
function storedEntries(): unknown[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(CUSTOM_NETWORKS_KEY) ?? "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

const entryChainId = (e: unknown) => (e && typeof e === "object" ? (e as { chainId?: unknown }).chainId : undefined);

/** Add or replace (by chain id) one network. */
export function upsertCustomNetwork(network: CustomNetwork): void {
  window.localStorage.setItem(
    CUSTOM_NETWORKS_KEY,
    JSON.stringify([...storedEntries().filter(e => entryChainId(e) !== network.chainId), network]),
  );
}

export function removeCustomNetwork(chainId: number): void {
  window.localStorage.setItem(
    CUSTOM_NETWORKS_KEY,
    JSON.stringify(storedEntries().filter(e => entryChainId(e) !== chainId)),
  );
}

/** Only apply a check to the exact record and RPC it read. Never recreate a removed network. */
export function updateDeploymentLenses(rpcUrl: string, record: V1DeploymentRecord, lenses: CustomNetwork["lenses"]) {
  const saved = customNetworkFor(record.chainId);
  if (!saved || saved.rpcUrl !== rpcUrl) return;
  const checked = parseRecord(record);
  if ("error" in checked || JSON.stringify(saved.record) !== JSON.stringify(checked.record)) return;
  if (saved.lenses[0] !== lenses[0]) upsertCustomNetwork({ ...saved, lenses });
  return { ...saved, lenses };
}

export function networkCurrency(chainId: number, symbol: string): Chain["nativeCurrency"] {
  const known = Object.values(chains).find(c => c.id === chainId);
  return known?.nativeCurrency ?? { name: symbol, symbol, decimals: 18 };
}

export function toViemChain(n: CustomNetwork): Chain {
  return {
    id: n.chainId,
    name: n.name,
    nativeCurrency: networkCurrency(n.chainId, n.currencySymbol),
    rpcUrls: { default: { http: [n.rpcUrl] } },
    ...(n.blockExplorerUrl ? { blockExplorers: { default: { name: "Explorer", url: n.blockExplorerUrl } } } : {}),
    testnet: Object.values(chains).find(c => c.id === n.chainId)?.testnet,
  };
}

/** The custom network for a chain id, if this browser has one. */
export function customNetworkFor(chainId: number | undefined): CustomNetwork | undefined {
  if (chainId === undefined) return undefined;
  return loadCustomNetworks().find(n => n.chainId === chainId);
}

/** A shareable JSON for a network: what someone else pastes into their Networks page. */
const PUBLIC_RPC_PATH_SEGMENTS = new Set([
  "rpc",
  "v1",
  "v2",
  "v3",
  "eth",
  "evm",
  "http",
  "mainnet",
  "testnet",
  "public",
]);

/**
 * Whether an RPC URL is safe to share. Fails closed: only a bare origin, or one with a few common
 * path words, with no query, fragment, credentials or token-like host label. Anything else may hold
 * an access key, so a shared setup leaves it out and the reader enters their own.
 */
export function rpcUrlLooksPrivate(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.search || u.hash || u.username || u.password) return true;
    if (u.hostname.split(".").some(label => /^[A-Za-z0-9_-]{20,}$/.test(label))) return true;
    return u.pathname
      .split("/")
      .filter(Boolean)
      .some(seg => !PUBLIC_RPC_PATH_SEGMENTS.has(seg.toLowerCase()));
  } catch {
    return true;
  }
}

/** The setup to share. A key-like RPC URL is left out; whoever adds the network enters their own. */
export function exportCustomNetwork(n: CustomNetwork): string {
  const rpcUrl = rpcUrlLooksPrivate(n.rpcUrl) ? undefined : n.rpcUrl;
  return JSON.stringify(
    { name: n.name, rpcUrl, currencySymbol: n.currencySymbol, blockExplorerUrl: n.blockExplorerUrl, record: n.record },
    null,
    2,
  );
}
