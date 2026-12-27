/**
 * The throwaway deploy key's lifetime (ADR-0072).
 *
 * The key is made in this browser and kept in localStorage until its deploy is finished and the
 * balance refunded, so a closed tab or a crash can resume or refund instead of stranding the funds.
 * After the refund it is marked `refundedAt` and deleted only once that refund is
 * REFUND_SETTLE_BLOCKS deep, a day has passed on the chain since it (REFUND_KEEP_SECONDS), and the
 * balance still reads 0 or no more than `allowedLeft` (`settleSession` in browser.ts). The depth
 * covers a lagging node or a shallow reorg; the day covers money still on its way (a second
 * transfer, an exchange withdrawal), which finds the key and can be refunded. Nothing else uses
 * the key, and after a renounced deploy it owns nothing.
 *
 * localStorage is readable by any script on this origin. The key only ever holds the deploy's gas
 * money, so that is the accepted trade for crash recovery (ADR-0072 §Key handling).
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const PREFIX = "efs.v1.deployKey.";

export interface DeploySession {
  privateKey: `0x${string}`;
  address: `0x${string}`;
  chainId: number;
  rpcUrl: string;
  name: string;
  currencySymbol: string;
  blockExplorerUrl?: string;
  /** Existing deployment the visitor agreed to replace when starting this run. */
  replaceDeployer?: `0x${string}`;
  /** An EAS already on the chain to reuse, with its registry. Omitted: the deploy brings its own. */
  existingEas?: { eas: `0x${string}`; schemaRegistry: `0x${string}` };
  demoContent: boolean;
  refundTo?: `0x${string}`;
  /** The chain's estimate of the EFSRouter creation at the last price check (decimal gas). */
  routerGas?: string;
  createdAt: number;
  /** Every transaction hash the key sent, in nonce order: goes into the record (provenance.ts). */
  txs: `0x${string}`[];
  /** Set once every step finished; only the refund is left. */
  deployed?: boolean;
  /** The block the refund landed in (decimal string). The key is kept until it has settled. */
  refundedAt?: string;
  /** Actual remainder at the refund block (decimal wei), never the maximum fee reserve. */
  allowedLeft?: string;
  /** Refunded before the deploy finished: its nonces no longer fit the plan, so it can only refund. */
  retired?: boolean;
}

/** How deep a refund must be before its key may be deleted. */
export const REFUND_SETTLE_BLOCKS = 3n;

/** How long (chain time, seconds) a refunded key is kept in case more funds arrive. "Forget"
 * drops it at once for whoever wants that. */
export const REFUND_KEEP_SECONDS = 86_400n;

export function newSession(fields: Omit<DeploySession, "privateKey" | "address" | "createdAt" | "txs">): DeploySession {
  const privateKey = generatePrivateKey();
  const session: DeploySession = {
    ...fields,
    privateKey,
    address: privateKeyToAccount(privateKey).address,
    createdAt: Date.now(),
    txs: [],
  };
  saveSession(session);
  return session;
}

export function saveSession(s: DeploySession): void {
  window.localStorage.setItem(PREFIX + s.address.toLowerCase(), JSON.stringify(s));
}

/** A tab can outlive another tab's deploy, refund or deletion of this key. */
export function isCurrentSession(s: DeploySession): boolean {
  return window.localStorage.getItem(PREFIX + s.address.toLowerCase()) === JSON.stringify(s);
}

export function listSessions(): DeploySession[] {
  if (typeof window === "undefined") return [];
  const out: DeploySession[] = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    try {
      const s = JSON.parse(window.localStorage.getItem(k) ?? "") as DeploySession;
      if (/^0x[0-9a-fA-F]{64}$/.test(s.privateKey) && privateKeyToAccount(s.privateKey).address === s.address) {
        out.push({ ...s, txs: Array.isArray(s.txs) ? s.txs : [] });
      }
    } catch {
      // skip a damaged entry rather than lose the others
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** Delete the key. Call only after its balance is refunded (or the user chose to abandon it). */
export function destroySession(address: `0x${string}`): void {
  window.localStorage.removeItem(PREFIX + address.toLowerCase());
}

/**
 * The refund field's next value when the connected wallet is `connected`: filled once per wallet.
 * A field the person cleared or typed stays as it is; one still holding the last wallet's address
 * follows a newly connected wallet.
 */
export function refundFieldFor(field: string, lastFilled: string | undefined, connected: string | undefined): string {
  if (!connected || connected === lastFilled) return field;
  return !field || field === lastFilled ? connected : field;
}

/**
 * May this key's deployment be saved over the network stored for its chain? Its own, yes; another
 * only if it is the one the person agreed to replace when making the key (`replaceDeployer`),
 * which holds until a save succeeds (`savedNetwork`).
 */
export function maySaveOver(s: DeploySession, storedDeployer: string | undefined): boolean {
  if (!storedDeployer) return true;
  const stored = storedDeployer.toLowerCase();
  return stored === s.address.toLowerCase() || stored === s.replaceDeployer?.toLowerCase();
}

/** The agreement to replace is used up once this key's network is saved. */
export function savedNetwork(s: DeploySession): void {
  if (s.replaceDeployer === undefined) return;
  s.replaceDeployer = undefined;
  saveSession(s);
}
