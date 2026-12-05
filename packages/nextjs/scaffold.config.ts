import * as chains from "viem/chains";
// Import these directly from their files (not the barrel) to avoid an import cycle.
import { HUMANODE_MAINNET_CHAIN_ID, HUMANODE_TESTNET5_CHAIN_ID } from "~~/utils/scaffold-eth/humanode";
import { DEVNET_CHAIN_ID } from "~~/utils/scaffold-eth/networkLabel";

export type ScaffoldConfig = {
  targetNetworks: readonly chains.Chain[];
  pollingInterval: number;
  alchemyApiKey: string;
  walletConnectProjectId: string;
  onlyLocalBurnerWallet: boolean;
};

const DEFAULT_ALCHEMY_API_KEY = "IZYEU2cWBgnFmgiTAgpWD";

type TargetChainLike = { id: number };

export function resolveDefaultTargetChain<TChain extends TargetChainLike>({
  targetChain,
  allowDevnetDefault = true,
  localAvailable,
  sepoliaChain,
  devnetChain,
  hardhatChain,
  available,
}: {
  targetChain: string;
  allowDevnetDefault?: boolean;
  localAvailable: boolean;
  sepoliaChain: TChain;
  devnetChain: TChain;
  hardhatChain: TChain;
  available: readonly TChain[];
}): TChain {
  const normalizedTarget = targetChain.trim().toLowerCase();
  const wantsSepolia = normalizedTarget === "sepolia" || normalizedTarget === "11155111";
  const wantsDevnet = allowDevnetDefault && (normalizedTarget === "devnet" || normalizedTarget === "26001993");
  const wantsLocal = normalizedTarget === "hardhat" || normalizedTarget === "local" || normalizedTarget === "31337";

  const defaultChain = wantsSepolia
    ? sepoliaChain
    : wantsDevnet
      ? devnetChain
      : wantsLocal
        ? hardhatChain
        : localAvailable
          ? hardhatChain
          : sepoliaChain;

  return available.includes(defaultChain) ? defaultChain : sepoliaChain;
}

// The three EFS environments are now THREE DISTINCT wagmi chains (ADR-0062):
//   • Sepolia      11155111  — live testnet
//   • EFS Devnet    26001993  — shared community fork on the VPS (its own chain id, so a wallet
//                              can't confuse it with a contributor's local node)
//   • Local (hardhat) 31337  — a developer's `yarn fork`, only present when a node is around
// Each is a real, explicit, persisted choice in the NetworkSwitcher — never auto-selected.

// Devnet RPC: the VPS by default; override with NEXT_PUBLIC_DEVNET_RPC_URL.
export const DEFAULT_DEVNET_RPC_URL = "https://178.104.79.94.nip.io/rpc";

// Agents running a parallel hardhat node (e.g. on 8546) set NEXT_PUBLIC_HARDHAT_RPC_URL
// so wagmi clients AND the burner-connector both target the same node. The burner
// reads the chain object's rpcUrls directly, so overriding wagmiConfig's transport
// alone isn't enough — patch the hardhat chain here.
const HARDHAT_RPC_URL = (process.env.NEXT_PUBLIC_HARDHAT_RPC_URL ?? "").trim();
const hardhatChain: chains.Chain = HARDHAT_RPC_URL
  ? {
      ...chains.hardhat,
      rpcUrls: {
        default: { http: [HARDHAT_RPC_URL] },
      },
    }
  : chains.hardhat;

// Keyless public Sepolia RPCs tried after Alchemy (see utils/scaffold-eth/networks.ts →
// getPreferredRpcUrls). These replace viem's built-in default, sepolia.drpc.org, which now answers
// every keyless request with HTTP 400. Keep every entry LIVE: viem's fallback transport moves on to
// the next endpoint even when a read legitimately reverts, so the last endpoint's answer is the error
// the app sees, and a dead entry turns every revert into "HTTP request failed". Checked 2026-10-26:
// both allow cross-origin calls from app.efs.eth.limo and return proper reverts. publicnode goes
// first because it absorbs a page-load burst: it answered all of 100 concurrent requests from that
// origin, while Tenderly answered 40 and throttled 60 with HTTP 429.
export const SEPOLIA_PUBLIC_RPC_URLS = [
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://sepolia.gateway.tenderly.co",
] as const;

// `NEXT_PUBLIC_SEPOLIA_RPC_URL` overrides Sepolia's RPC the same way
// NEXT_PUBLIC_HARDHAT_RPC_URL overrides the fork's: set, it goes first with Alchemy second;
// unset, Alchemy goes first and SEPOLIA_PUBLIC_RPC_URLS follow.
const SEPOLIA_RPC_URL = (process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL ?? "").trim();
const sepoliaChain: chains.Chain = {
  ...chains.sepolia,
  rpcUrls: {
    default: { http: SEPOLIA_RPC_URL ? [SEPOLIA_RPC_URL] : [...SEPOLIA_PUBLIC_RPC_URLS] },
  },
};

// The shared community devnet as a first-class chain. The metadata (name, nativeCurrency)
// is what an external wallet shows in its one-time `wallet_addEthereumChain` prompt.
const DEVNET_RPC_URL = (process.env.NEXT_PUBLIC_DEVNET_RPC_URL ?? "").trim() || DEFAULT_DEVNET_RPC_URL;
const efsDevnetChain: chains.Chain = {
  id: DEVNET_CHAIN_ID,
  name: "EFS Devnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [DEVNET_RPC_URL] } },
  testnet: true,
};

// Humanode: Testnet 5 (14853) and mainnet (5234), offered only when NEXT_PUBLIC_ENABLE_HUMANODE=true.
// EFS isn't deployed on either yet, so the flag stays off in every published build until it is.
// Name, currency and RPCs are the ethereum-lists chain registry's (eip155-14853 / eip155-5234);
// NEXT_PUBLIC_HUMANODE_TESTNET5_RPC_URL / NEXT_PUBLIC_HUMANODE_RPC_URL point them elsewhere, such as
// the local rehearsal chain (packages/hardhat: `yarn chain:humanode-local`). Every write on them bids
// the latest block's base fee with no tip (utils/scaffold-eth/humanode.ts).
export const HUMANODE_ENABLED = process.env.NEXT_PUBLIC_ENABLE_HUMANODE === "true";
const HUMANODE_TESTNET5_RPC_URL =
  (process.env.NEXT_PUBLIC_HUMANODE_TESTNET5_RPC_URL ?? "").trim() ||
  "https://explorer-rpc-http.testnet5.stages.humanode.io";
const HUMANODE_RPC_URL =
  (process.env.NEXT_PUBLIC_HUMANODE_RPC_URL ?? "").trim() || "https://explorer-rpc-http.mainnet.stages.humanode.io";
const humanodeNativeCurrency = { name: "eHMND", symbol: "eHMND", decimals: 18 } as const;
const humanodeTestnet5Chain: chains.Chain = {
  id: HUMANODE_TESTNET5_CHAIN_ID,
  name: "Humanode Testnet 5",
  nativeCurrency: humanodeNativeCurrency,
  rpcUrls: { default: { http: [HUMANODE_TESTNET5_RPC_URL] } },
  testnet: true,
};
const humanodeChain: chains.Chain = {
  id: HUMANODE_MAINNET_CHAIN_ID,
  name: "Humanode",
  nativeCurrency: humanodeNativeCurrency,
  rpcUrls: { default: { http: [HUMANODE_RPC_URL] } },
};

// Which network the UI defaults to (the chain reads run on before any wallet connects, and
// the network the store starts on — `targetNetworks[0]`). The SWITCHER's display order is
// independent of this (it sorts Sepolia → Devnet → Local; see NetworkSwitcher).
//
// `NEXT_PUBLIC_TARGET_CHAIN` accepts sepolia|11155111, devnet|26001993,
// local|hardhat|31337. Blank/whitespace counts as UNSET.
// Default by build type when unset: `next dev` → Local; `next build` (deployed) → Sepolia.
// Production Devnet-first builds must also set NEXT_PUBLIC_ALLOW_DEVNET_DEFAULT=true; this keeps
// the public app.efs.eth.limo/.link export Sepolia-first even if an old publish env still says devnet.
const TARGET_CHAIN = (process.env.NEXT_PUBLIC_TARGET_CHAIN ?? "").trim().toLowerCase();
const HARDHAT_RPC_CONFIGURED = HARDHAT_RPC_URL.length > 0;
// Local is only offered when a local node is plausibly present: a dev build, or an explicit
// hardhat RPC. A deployed public build never lists Local (nothing on the visitor's machine).
const LOCAL_AVAILABLE = process.env.NODE_ENV !== "production" || HARDHAT_RPC_CONFIGURED;
const ALLOW_DEVNET_DEFAULT =
  process.env.NODE_ENV !== "production" || process.env.NEXT_PUBLIC_ALLOW_DEVNET_DEFAULT === "true";

const RECOGNIZED = ["", "hardhat", "local", "31337", "sepolia", "11155111", "devnet", "26001993"];
if (!RECOGNIZED.includes(TARGET_CHAIN)) {
  console.warn(
    `[scaffold.config] Unrecognized NEXT_PUBLIC_TARGET_CHAIN="${TARGET_CHAIN}" — using the build default. Use one of: sepolia, devnet, local.`,
  );
}
if ((TARGET_CHAIN === "devnet" || TARGET_CHAIN === "26001993") && !ALLOW_DEVNET_DEFAULT) {
  console.warn(
    "[scaffold.config] Ignoring NEXT_PUBLIC_TARGET_CHAIN=devnet for a production build. Set NEXT_PUBLIC_ALLOW_DEVNET_DEFAULT=true only for a Devnet-first deployment.",
  );
}

// Available networks: Sepolia + Devnet always; Local only when a node is around; Humanode only
// behind its flag. Humanode is never the default network.
const available: chains.Chain[] = [sepoliaChain, efsDevnetChain];
if (LOCAL_AVAILABLE) available.push(hardhatChain);
if (HUMANODE_ENABLED) available.push(humanodeTestnet5Chain, humanodeChain);

// Resolve the default (first) network. Explicit overrides win except production Devnet defaults,
// which require the allow flag above; otherwise dev → Local, deployed → Sepolia.
const defaultChain = resolveDefaultTargetChain({
  targetChain: TARGET_CHAIN,
  allowDevnetDefault: ALLOW_DEVNET_DEFAULT,
  localAvailable: LOCAL_AVAILABLE,
  sepoliaChain,
  devnetChain: efsDevnetChain,
  hardhatChain,
  available,
});

// Default first (store init); the rest follow. Non-empty tuple — wagmi's createConfig requires it.
const targetNetworks = [defaultChain, ...available.filter(c => c !== defaultChain)] as [
  chains.Chain,
  ...chains.Chain[],
];

const scaffoldConfig = {
  // The networks on which your DApp is live
  targetNetworks,

  // The interval at which your front-end polls the RPC servers for new data
  // it has no effect if you only target the local network (default is 4000)
  pollingInterval: 30000,

  // This is ours Alchemy's default API key.
  // You can get your own at https://dashboard.alchemyapi.io
  // It's recommended to store it in an env variable:
  // .env.local for local testing, and in the Vercel/system env config for live apps.
  alchemyApiKey: process.env.NEXT_PUBLIC_ALCHEMY_API_KEY || DEFAULT_ALCHEMY_API_KEY,

  // This is ours WalletConnect's default project ID.
  // You can get your own at https://cloud.walletconnect.com
  // It's recommended to store it in an env variable:
  // .env.local for local testing, and in the Vercel/system env config for live apps.
  walletConnectProjectId: process.env.NEXT_PUBLIC_WALLET_CONNECT_PROJECT_ID || "3a8170812b534d0ff9d794f19a901d64",

  // Only show the Burner Wallet when running on hardhat network
  onlyLocalBurnerWallet: false,
} as const satisfies ScaffoldConfig;

export default scaffoldConfig;
