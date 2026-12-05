import { connectorsForWallets } from "@rainbow-me/rainbowkit";
import {
  coinbaseWallet,
  ledgerWallet,
  metaMaskWallet,
  rainbowWallet,
  safeWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import * as chains from "viem/chains";
import scaffoldConfig, { HUMANODE_ENABLED } from "~~/scaffold.config";
import { rainbowkitBurnerWallet } from "~~/services/web3/chainAwareBurnerWallet";
import {
  BURNER_WALLET_PK_STORAGE_KEY,
  FAUCET_URL,
  isInstantBurnerSessionEnabled,
  normalizeStoredBurnerPrivateKey,
  shouldClearStoredHardhatBurner,
  shouldRestoreBurnerOnLoad,
  shouldSeedHardhatBurner,
} from "~~/utils/scaffold-eth";
import { HARDHAT_ACCOUNTS } from "~~/utils/scaffold-eth/hardhatAccounts";
import { pinConnectorFees } from "~~/utils/scaffold-eth/humanode";

// Polyfill indexedDB for server-side build/prerendering
if (typeof window === "undefined" && !global.indexedDB) {
  const mockDB = {
    createObjectStore: () => {},
    transaction: () => ({
      objectStore: () => ({
        get: () => ({
          set onsuccess(cb: any) {
            if (cb) cb({ target: { result: null } });
          },
        }),
        put: () => ({
          set onsuccess(cb: any) {
            if (cb) cb({ target: { result: null } });
          },
        }),
        add: () => ({
          set onsuccess(cb: any) {
            if (cb) cb({ target: { result: null } });
          },
        }),
        delete: () => ({
          set onsuccess(cb: any) {
            if (cb) cb({ target: { result: null } });
          },
        }),
        clear: () => ({
          set onsuccess(cb: any) {
            if (cb) cb({ target: { result: null } });
          },
        }),
        getAll: () => ({
          set onsuccess(cb: any) {
            if (cb) cb({ target: { result: [] } });
          },
        }),
      }),
    }),
  };
  global.indexedDB = {
    open: () => ({
      result: mockDB,
      set onupgradeneeded(cb: any) {
        if (cb) cb({ target: { result: mockDB } });
      },
      set onsuccess(cb: any) {
        if (cb) cb({ target: { result: mockDB } });
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  } as any;
}

const { onlyLocalBurnerWallet, targetNetworks } = scaffoldConfig;
const hardhatChainId = (chains.hardhat as chains.Chain).id;
const defaultChainId = targetNetworks[0].id;
const hasHardhatTarget = targetNetworks.some(n => n.id === hardhatChainId);
const restoreBurnerOnLoad = shouldRestoreBurnerOnLoad({
  instantBurnerEnabled: isInstantBurnerSessionEnabled({
    faucetUrl: FAUCET_URL,
    flag: process.env.NEXT_PUBLIC_INSTANT_BURNER_SESSION,
  }),
});

// Seed the burner wallet with a pre-funded hardhat account on local hardhat, and
// clear those public keys before any non-hardhat target can faucet-fund a burner.
// Subsequent local visits keep the account the user last switched to via
// DevWalletSwitcher.
if (typeof window !== "undefined") {
  const existing = normalizeStoredBurnerPrivateKey(window.localStorage.getItem(BURNER_WALLET_PK_STORAGE_KEY));
  const hardhatPrivateKeys = HARDHAT_ACCOUNTS.map(account => account.pk);
  if (
    shouldClearStoredHardhatBurner({
      targetChainId: defaultChainId,
      hardhatChainId,
      storedPrivateKey: existing,
      hardhatPrivateKeys,
    })
  ) {
    window.localStorage.removeItem(BURNER_WALLET_PK_STORAGE_KEY);
  } else if (shouldSeedHardhatBurner({ hasHardhatTarget, defaultChainId, hardhatChainId }) && !existing) {
    const pick = HARDHAT_ACCOUNTS[Math.floor(Math.random() * HARDHAT_ACCOUNTS.length)];
    window.localStorage.setItem(BURNER_WALLET_PK_STORAGE_KEY, pick.pk);
  }
}

const wallets = [
  metaMaskWallet,
  walletConnectWallet,
  ledgerWallet,
  coinbaseWallet,
  rainbowWallet,
  safeWallet,
  // AGENT-NOTE: With Sepolia now in targetNetworks and `onlyLocalBurnerWallet: false`,
  // the burner is reachable on Sepolia by design. The instant editing wallet flow
  // clears public hardhat keys before Sepolia can faucet-fund a burner.
  // Do NOT "fix" this by setting `onlyLocalBurnerWallet: true` — the gate's first
  // clause (`!targetNetworks.some(id !== hardhat)`) is false the moment a non-hardhat
  // network is present, so flipping the flag would REMOVE the burner entirely and
  // break the local dev flow.
  ...(!targetNetworks.some(network => network.id !== hardhatChainId) || !onlyLocalBurnerWallet
    ? typeof window !== "undefined"
      ? [() => rainbowkitBurnerWallet({ restoreOnLoad: restoreBurnerOnLoad })]
      : []
    : []),
];

/**
 * wagmi connectors for the wagmi context. With NEXT_PUBLIC_ENABLE_HUMANODE on, each one's provider
 * pins Humanode fees (utils/scaffold-eth/humanode.ts); with it off they are RainbowKit's as-is.
 */
export const wagmiConnectors = pinConnectorFees(
  connectorsForWallets(
    [
      {
        groupName: "Supported Wallets",
        wallets,
      },
    ],

    {
      appName: "scaffold-eth-2",
      projectId: scaffoldConfig.walletConnectProjectId,
    },
  ),
  HUMANODE_ENABLED,
);
