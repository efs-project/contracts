import * as dotenv from "dotenv";
dotenv.config();
import { boolEnv, envOr, positiveIntEnvOr } from "./env";
import { HUMANODE_BASE_FEE_GWEI } from "./deploy-lib/addresses";
import { HardhatUserConfig, extendProvider } from "hardhat/config";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-chai-matchers";
import "@typechain/hardhat";
import "hardhat-gas-reporter";
import "solidity-coverage";
import "@nomicfoundation/hardhat-verify";
import "hardhat-deploy";
import "hardhat-deploy-ethers";
import "@openzeppelin/hardhat-upgrades";
import { task } from "hardhat/config";
import generateTsAbis from "./scripts/generateTsAbis";
import { TxGasCapProvider } from "./gasCap";
import "./tasks/deployChainPrereqs";
import "./tasks/deployEfs";
import "./tasks/deployEfsViews";
import "./tasks/mirrorUpgrade";
import "./tasks/seedDataset";

// If not set, it uses Scaffold-ETH-2's public default Alchemy API key.
// You can get your own at https://dashboard.alchemyapi.io.
// This default is shared with the Scaffold-ETH community and rotates
// occasionally - keep this value synced with upstream:
// https://github.com/scaffold-eth/scaffold-eth-2/blob/main/packages/hardhat/hardhat.config.ts
const providerApiKey = envOr("ALCHEMY_API_KEY", "IZYEU2cWBgnFmgiTAgpWD");
// If not set, it uses the hardhat account 0 private key.
// You can generate a random account with `yarn generate` or `yarn account:import` to import your existing PK
const defaultHardhatPrivateKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
// Do not use envOr here: a blank runtime key must not be replaced. But note an UNSET key
// still falls back to the public Hardhat dev key below, on every network. The
// `runHardhatDeployWithPK` wrapper sets it; tools that write to live chains must check the
// signer themselves (seed:dataset refuses this key off local chains).
const deployerPrivateKey = process.env.__RUNTIME_DEPLOYER_PRIVATE_KEY ?? defaultHardhatPrivateKey;
// If not set, it uses our block explorers default API keys.
const etherscanApiKey = envOr("ETHERSCAN_MAINNET_API_KEY", "DNXJA8RX2Q3VZ4URQIWP7Z68CJXQZSC6AW");
const etherscanOptimisticApiKey = envOr("ETHERSCAN_OPTIMISTIC_API_KEY", "RM62RDISS1RH448ZY379NX625ASG1N633R");
const basescanApiKey = envOr("BASESCAN_API_KEY", "ZZZEIPMT1MNJ8526VV2Y744CA7TNZR64G6");

const config: HardhatUserConfig = {
  solidity: {
    compilers: [
      {
        version: "0.8.28",
        settings: {
          // Pinned, not left to Hardhat's default: v1 runs on pre-Cancun chains (Humanode is
          // Shanghai), and the Sepolia deployment was built for paris. A Hardhat upgrade that
          // changed the default would otherwise silently emit MCOPY/TSTORE.
          evmVersion: "paris",
          optimizer: {
            enabled: true,
            // https://docs.soliditylang.org/en/latest/using-the-compiler.html#optimizer-options
            runs: 200,
          },
          viaIR: true,
        },
      },
      {
        version: "0.8.26",
        settings: {
          // Pinned, not left to Hardhat's default: v1 runs on pre-Cancun chains (Humanode is
          // Shanghai), and the Sepolia deployment was built for paris. A Hardhat upgrade that
          // changed the default would otherwise silently emit MCOPY/TSTORE.
          evmVersion: "paris",
          optimizer: {
            enabled: true,
            runs: 200,
          },
          viaIR: true,
        },
      },
    ],
  },
  defaultNetwork: "localhost",
  namedAccounts: {
    deployer: {
      // By default, it will take the first Hardhat account as the deployer
      default: 0,
    },
  },
  networks: {
    // View the networks that are pre-configured.
    // If the network you are looking for is not here you can add new network settings
    hardhat: {
      gasPrice: "auto",
      gas: "auto",
      gasMultiplier: 3,
      // Defaults to 31337 (local fork / CI determinism, ADR-0037). Override with
      // HARDHAT_CHAIN_ID=26001993 to run/regenerate the devnet's own chain (ADR-0062) —
      // e.g. generating `deployedContracts[26001993]` or running the VPS node's chain id locally.
      chainId: positiveIntEnvOr("HARDHAT_CHAIN_ID", 31337),
      forking: {
        // Blank `.env` values are treated as unset. This protects fork rehearsals
        // from `FORK_BLOCK=` becoming Number("") === 0.
        url: envOr("SEPOLIA_FORK_RPC_URL", `https://eth-sepolia.g.alchemy.com/v2/${providerApiKey}`),
        // Pinned Sepolia block - makes deployed contract addresses, EAS schema UIDs,
        // and the resulting `deployedContracts.ts` byte-identical across environments
        // (local hardhat fork, CI, the devnet VPS, the Vite client). See ADR-0037.
        // Override with FORK_BLOCK=10691001 to bump the pin (requires regenerating
        // deployedContracts.ts and a new EFS commit SHA - that's the coordination unit).
        blockNumber: positiveIntEnvOr("FORK_BLOCK", 10_691_000),
        enabled: boolEnv("MAINNET_FORKING_ENABLED"),
      },
      // forking: {
      //   url: `https://eth-mainnet.alchemyapi.io/v2/${providerApiKey}`,
      //   enabled: process.env.MAINNET_FORKING_ENABLED === "true",
      // },
    },
    localhost: {
      // Override via LOCALHOST_RPC_URL when running multiple chains concurrently (e.g. a
      // second agent on port 8546). Keeps `yarn deploy` / `yarn simulate` pointed at the
      // right node without editing this file. See AGENTS.md -> "Running alongside another project".
      url: envOr("LOCALHOST_RPC_URL", "http://127.0.0.1:8545"),
      gasPrice: 2_000_000_000, // 2 gwei - comfortably above any forked baseFee
    },
    // LOCAL rehearsal of a Humanode deploy — never a real network. Point it at the anvil that
    // scripts/humanodeLocalChain.ts starts (chain id 14853, Shanghai, base fee pinned at Humanode's
    // fixed fee). No `accounts`: transactions are signed by that node's own dev accounts.
    humanodeLocal: {
      url: envOr("HUMANODE_LOCAL_RPC_URL", "http://127.0.0.1:8571"),
      // Bid exactly the fixed base fee as a legacy gas price. Asking the node would not do: like
      // Humanode's eth_feeHistory, it quotes the next block below the fee it then charges. Set
      // HUMANODE_BASE_FEE_GWEI for both this and the chain script if Humanode's fee has moved.
      gasPrice: positiveIntEnvOr("HUMANODE_BASE_FEE_GWEI", HUMANODE_BASE_FEE_GWEI) * 1_000_000_000,
    },
    mainnet: {
      url: `https://eth-mainnet.alchemyapi.io/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    sepolia: {
      // SEPOLIA_RPC_URL overrides the default Alchemy endpoint so the live deploy (deploy:efs
      // --network sepolia) can use any provider, e.g. Infura: https://sepolia.infura.io/v3/<key>.
      url: envOr("SEPOLIA_RPC_URL", `https://eth-sepolia.g.alchemy.com/v2/${providerApiKey}`),
      accounts: [deployerPrivateKey],
    },
    arbitrum: {
      url: `https://arb-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    arbitrumSepolia: {
      url: `https://arb-sepolia.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    optimism: {
      url: `https://opt-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api-optimistic.etherscan.io",
          apiKey: etherscanOptimisticApiKey,
        },
      },
    },
    optimismSepolia: {
      url: `https://opt-sepolia.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api-sepolia-optimistic.etherscan.io",
          apiKey: etherscanOptimisticApiKey,
        },
      },
    },
    polygon: {
      url: `https://polygon-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    polygonMumbai: {
      url: `https://polygon-mumbai.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    polygonZkEvm: {
      url: `https://polygonzkevm-mainnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    polygonZkEvmTestnet: {
      url: `https://polygonzkevm-testnet.g.alchemy.com/v2/${providerApiKey}`,
      accounts: [deployerPrivateKey],
    },
    gnosis: {
      url: "https://rpc.gnosischain.com",
      accounts: [deployerPrivateKey],
    },
    chiado: {
      url: "https://rpc.chiadochain.net",
      accounts: [deployerPrivateKey],
    },
    base: {
      url: "https://mainnet.base.org",
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api.basescan.org",
          apiKey: basescanApiKey,
        },
      },
    },
    baseSepolia: {
      url: "https://sepolia.base.org",
      accounts: [deployerPrivateKey],
      verify: {
        etherscan: {
          apiUrl: "https://api-sepolia.basescan.org",
          apiKey: basescanApiKey,
        },
      },
    },
    scrollSepolia: {
      url: "https://sepolia-rpc.scroll.io",
      accounts: [deployerPrivateKey],
    },
    scroll: {
      url: "https://rpc.scroll.io",
      accounts: [deployerPrivateKey],
    },
    pgn: {
      url: "https://rpc.publicgoods.network",
      accounts: [deployerPrivateKey],
    },
    pgnTestnet: {
      url: "https://sepolia.publicgoods.network",
      accounts: [deployerPrivateKey],
    },
    celo: {
      url: "https://forno.celo.org",
      accounts: [deployerPrivateKey],
    },
    celoAlfajores: {
      url: "https://alfajores-forno.celo-testnet.org",
      accounts: [deployerPrivateKey],
    },
  },
  // configuration for harhdat-verify plugin
  etherscan: {
    apiKey: `${etherscanApiKey}`,
  },
  // configuration for etherscan-verify from hardhat-deploy plugin
  verify: {
    etherscan: {
      apiKey: `${etherscanApiKey}`,
    },
  },
  sourcify: {
    enabled: false,
  },
};

// Clamp every transaction's gas limit on chains that cap it (Humanode); a pass-through elsewhere.
extendProvider(provider => new TxGasCapProvider(provider));

// Extend the deploy task
task("deploy").setAction(async (args, hre, runSuper) => {
  // Run the original deploy task
  await runSuper(args);
  // Force run the generateTsAbis script
  await generateTsAbis(hre);
});

export default config;
