import { DEVNET_CHAIN_ID } from "./networkLabel";
import * as chains from "viem/chains";
import scaffoldConfig from "~~/scaffold.config";
import { customNetworkFor } from "~~/utils/efs/customNetworks";

type ChainAttributes = {
  // color | [lightThemeColor, darkThemeColor]
  color: string | [string, string];
  // Used to fetch price by providing mainnet token address
  // for networks having native currency other than ETH
  nativeCurrencyTokenAddress?: string;
};

export type ChainWithAttributes = chains.Chain & Partial<ChainAttributes>;
export type AllowedChainIds = (typeof scaffoldConfig.targetNetworks)[number]["id"];

// Mapping of chainId to RPC chain name an format followed by alchemy and infura
export const RPC_CHAIN_NAMES: Record<number, string> = {
  [chains.mainnet.id]: "eth-mainnet",
  [chains.goerli.id]: "eth-goerli",
  [chains.sepolia.id]: "eth-sepolia",
  [chains.optimism.id]: "opt-mainnet",
  [chains.optimismGoerli.id]: "opt-goerli",
  [chains.optimismSepolia.id]: "opt-sepolia",
  [chains.arbitrum.id]: "arb-mainnet",
  [chains.arbitrumGoerli.id]: "arb-goerli",
  [chains.arbitrumSepolia.id]: "arb-sepolia",
  [chains.polygon.id]: "polygon-mainnet",
  [chains.polygonMumbai.id]: "polygon-mumbai",
  [chains.polygonAmoy.id]: "polygon-amoy",
  [chains.astar.id]: "astar-mainnet",
  [chains.polygonZkEvm.id]: "polygonzkevm-mainnet",
  [chains.polygonZkEvmTestnet.id]: "polygonzkevm-testnet",
  [chains.base.id]: "base-mainnet",
  [chains.baseGoerli.id]: "base-goerli",
  [chains.baseSepolia.id]: "base-sepolia",
  [chains.celo.id]: "celo-mainnet",
  [chains.celoAlfajores.id]: "celo-alfajores",
};

export const getAlchemyHttpUrl = (chainId: number) => {
  return scaffoldConfig.alchemyApiKey && RPC_CHAIN_NAMES[chainId]
    ? `https://${RPC_CHAIN_NAMES[chainId]}.g.alchemy.com/v2/${scaffoldConfig.alchemyApiKey}`
    : undefined;
};

function hasExplicitRpcOverride(chainRpcUrls: readonly string[]): boolean {
  const explicitUrls = [
    process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL,
    process.env.NEXT_PUBLIC_DEVNET_RPC_URL,
    process.env.NEXT_PUBLIC_HARDHAT_RPC_URL,
  ]
    .map(url => url?.trim())
    .filter((url): url is string => !!url);

  return chainRpcUrls.some(url => explicitUrls.includes(url));
}

/**
 * The order the app tries a chain's RPC endpoints in, shared by wagmi reads and the burner
 * wallet's writes so the two can never disagree. An explicit NEXT_PUBLIC_*_RPC_URL override
 * goes first; otherwise Alchemy goes ahead of the chain's public default RPCs, because those
 * rot (viem's Sepolia default, sepolia.drpc.org, now rejects keyless traffic with HTTP 400, so
 * scaffold.config.ts replaces it with SEPOLIA_PUBLIC_RPC_URLS).
 */
export function getPreferredRpcUrls(chain: chains.Chain): readonly string[] {
  const chainRpcUrls = chain.rpcUrls.default.http;
  // A network added on the Networks page is read through the RPC its owner typed, and only that.
  if (customNetworkFor(chain.id)) return chainRpcUrls;
  const alchemyUrl = getAlchemyHttpUrl(chain.id);
  const ordered = hasExplicitRpcOverride(chainRpcUrls) ? [...chainRpcUrls, alchemyUrl] : [alchemyUrl, ...chainRpcUrls];
  return [...new Set(ordered.filter((url): url is string => !!url))];
}

export const NETWORKS_EXTRA_DATA: Record<string, ChainAttributes> = {
  [chains.hardhat.id]: {
    color: "#b8af0c",
  },
  [chains.mainnet.id]: {
    color: "#ff8b9e",
  },
  [chains.sepolia.id]: {
    color: ["#5f4bb6", "#87ff65"],
  },
  [chains.gnosis.id]: {
    color: "#48a9a6",
  },
  [chains.polygon.id]: {
    color: "#2bbdf7",
    nativeCurrencyTokenAddress: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0",
  },
  [chains.polygonMumbai.id]: {
    color: "#92D9FA",
    nativeCurrencyTokenAddress: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0",
  },
  [chains.optimismSepolia.id]: {
    color: "#f01a37",
  },
  [chains.optimism.id]: {
    color: "#f01a37",
  },
  [chains.arbitrumSepolia.id]: {
    color: "#28a0f0",
  },
  [chains.arbitrum.id]: {
    color: "#28a0f0",
  },
  [chains.fantom.id]: {
    color: "#1969ff",
  },
  [chains.fantomTestnet.id]: {
    color: "#1969ff",
  },
  [chains.scrollSepolia.id]: {
    color: "#fbebd4",
  },
  [chains.celo.id]: {
    color: "#FCFF52",
  },
  [chains.celoAlfajores.id]: {
    color: "#476520",
  },
};

/**
 * Gives the block explorer transaction URL, returns empty string if the network is a local chain
 */
export function getBlockExplorerTxLink(chainId: number, txnHash: string) {
  const custom = customNetworkFor(chainId);
  if (custom) return custom.blockExplorerUrl ? `${custom.blockExplorerUrl}/tx/${txnHash}` : "";
  const chainNames = Object.keys(chains);

  const targetChainArr = chainNames.filter(chainName => {
    const wagmiChain = chains[chainName as keyof typeof chains];
    return wagmiChain.id === chainId;
  });

  if (targetChainArr.length === 0) {
    return "";
  }

  const targetChain = targetChainArr[0] as keyof typeof chains;
  const blockExplorerTxURL = chains[targetChain]?.blockExplorers?.default?.url;

  if (!blockExplorerTxURL) {
    return "";
  }

  return `${blockExplorerTxURL}/tx/${txnHash}`;
}

/**
 * Gives the block explorer URL for a given address.
 * Defaults to Etherscan if no (wagmi) block explorer is configured for the network.
 */
export function getBlockExplorerAddressLink(network: chains.Chain, address: string) {
  const blockExplorerBaseURL = network.blockExplorers?.default?.url;
  // Local hardhat (31337) → the in-app blockexplorer, which reads the local node. (Falling through
  // to mainnet Etherscan would open misleading mainnet links for local fork addresses.)
  if (network.id === chains.hardhat.id) {
    return `/blockexplorer/address/${address}`;
  }
  // EFS Devnet (26001993, ADR-0062): a remote Sepolia fork with no block explorer. The in-app
  // explorer is Local-only — its block list / tx history come from a hardhat test client over
  // localhost WS (`useFetchBlocks`), so it can't serve devnet — and Etherscan would show mainnet,
  // not fork state. Emit no link rather than a misleading one; callers treat "" as "not linkable".
  if (network.id === DEVNET_CHAIN_ID) {
    return "";
  }

  if (!blockExplorerBaseURL) {
    if (customNetworkFor(network.id)) return "";
    return `https://etherscan.io/address/${address}`;
  }

  return `${blockExplorerBaseURL}/address/${address}`;
}

/**
 * @returns targetNetworks array containing networks configured in scaffold.config including extra network metadata
 */
export function getTargetNetworks(): ChainWithAttributes[] {
  return scaffoldConfig.targetNetworks.map(targetNetwork => ({
    ...targetNetwork,
    ...NETWORKS_EXTRA_DATA[targetNetwork.id],
  }));
}
