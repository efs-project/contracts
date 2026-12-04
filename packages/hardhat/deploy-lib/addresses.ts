// Canonical chain constants for the EFS deploy (Phase D).
//
// EAS + SchemaRegistry are the canonical Sepolia deployments (also present on the pinned Sepolia
// fork). CreateX is the canonical cross-chain factory (same address everywhere). These are the
// per-chain constants the verify gate asserts against (`proxy.getEAS() == EAS`).
//
// They are right ONLY on the chains in CANONICAL_ADDRESS_CHAIN_IDS. Deploy code must not read them
// directly: it asks deploy-lib/chain.ts (`chainAddresses()`), which picks by chain id.

/// CreateX canonical factory — identical address on Sepolia, mainnet, and most chains.
export const CREATEX_ADDRESS = "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed";

/// EAS on Sepolia (and the pinned fork).
export const EAS_ADDRESS = "0xC2679fBD37d54388Ce493F1DB75320D236e1815e";

/// EAS SchemaRegistry on Sepolia (and the pinned fork). The deploy reads it from EAS at runtime and
/// falls back to this constant.
export const SCHEMA_REGISTRY_ADDRESS = "0x0a7E2Ff54e76B8E6659aedc9103FB21c038050D0";

/// The canonical EFS.eth Safe (team multisig) the Sepolia/mainnet ceremony deploys FROM (PR #24
/// 50yr-review, M-4). Because the Safe is the CreateX caller, it is mixed into every CREATE3 salt — so
/// the realized proxy addresses AND the 9 schema UIDs are keyed to THIS address. A typo to a different
/// *valid* Safe would pass the shape checks (code + threshold + owners) yet silently key the entire
/// permanent deploy to the wrong place. So the ceremony asserts the supplied EFS_SAFE_ADDRESS equals
/// this constant on real networks. If the EFS.eth Safe address legitimately changes, update this
/// constant in the same PR that re-signs the freeze table (a deliberate edit, never a silent env typo).
/// Override only for a one-off with EFS_SAFE_EXPECTED_OVERRIDE=1 (e.g. a throwaway test Safe on a public
/// testnet) — never for the real freeze.
export const EXPECTED_EFS_SAFE = "0x1Ad8B0a3F7F6892e9206FcA4c93871FEA3cA11D7";

// ── Per-chain selection ──────────────────────────────────────────────────────────────────────────

export const SEPOLIA_CHAIN_ID = 11155111;
/// The local pinned Sepolia fork (ADR-0037).
export const LOCAL_FORK_CHAIN_ID = 31337;
/// The EFS devnet — also a pinned Sepolia fork (ADR-0062).
export const DEVNET_CHAIN_ID = 26001993;

/// Humanode (Substrate Frontier, Shanghai EVM). Neither EAS, SchemaRegistry nor CreateX exists
/// there, and CreateX will not be at its canonical address. All three are deployed by the
/// `deploy:chain-prereqs` task through the Safe singleton factory (CREATE2, fixed salt) and their
/// addresses are read from that task's record — never from the Sepolia constants above.
export const HUMANODE_MAINNET_CHAIN_ID = 5234;
export const HUMANODE_TESTNET5_CHAIN_ID = 14853;

/// Humanode accepts at most 52,000,000 gas in one transaction (both chains, measured 2026-12-04),
/// and its eth_estimateGas can overshoot by about 10%. So the deploy never sends more than
/// 48,000,000: hardhat's provider is wrapped to clamp every transaction's gas limit (gasCap.ts).
export const HUMANODE_TX_GAS_LIMIT = 52_000_000;
export const HUMANODE_TX_GAS_CAP = 48_000_000;

/// Humanode's base fee is fixed between runtime upgrades and the priority fee is 0. It was 715,000
/// gwei on 2026-12-04 and has moved at upgrades before (10,000 → 4,300,000 → 715,000 gwei since late
/// October 2026): read the latest block's baseFeePerGas before a real deploy, and read every HMND
/// cost figure as "at 715,000 gwei".
export const HUMANODE_BASE_FEE_GWEI = 715_000;

/// The most gas one transaction may carry on this chain under the deploy's own rule, if it has one.
export function txGasCap(chainId: number): number | undefined {
  return needsPrerequisites(chainId) ? HUMANODE_TX_GAS_CAP : undefined;
}

/// Chains where the constants above are the right addresses: Sepolia and its two forks.
export const CANONICAL_ADDRESS_CHAIN_IDS: readonly number[] = [SEPOLIA_CHAIN_ID, LOCAL_FORK_CHAIN_ID, DEVNET_CHAIN_ID];

/// Chains where EAS, SchemaRegistry and CreateX come from the prerequisites record.
export const PREREQUISITE_CHAIN_IDS: readonly number[] = [HUMANODE_MAINNET_CHAIN_ID, HUMANODE_TESTNET5_CHAIN_ID];

export function usesCanonicalAddresses(chainId: number): boolean {
  return CANONICAL_ADDRESS_CHAIN_IDS.includes(chainId);
}

export function needsPrerequisites(chainId: number): boolean {
  return PREREQUISITE_CHAIN_IDS.includes(chainId);
}

/// The chains the EFS deploy accepts. Every other chain id is refused (deploy/00_efs_core.ts).
export function isSupportedDeployChain(chainId: number): boolean {
  return usesCanonicalAddresses(chainId) || needsPrerequisites(chainId);
}

/// Chains with no adversarial mempool between ANCHOR registration and bootstrap: the local fork and
/// the operator-run devnet. Only here may the EOA path register + bootstrap without being asked.
export function isForkChain(chainId: number): boolean {
  return chainId === LOCAL_FORK_CHAIN_ID || chainId === DEVNET_CHAIN_ID;
}

// ── Prerequisites: factory, salt and bytecode pins (deploy-lib/prerequisites.ts) ─────────────────

/// Safe singleton factory: a CREATE2 deployer (call it with `salt ++ initCode`). On both Humanode
/// chains at this address with the same 69-byte runtime code (eth_getCode, 2026-12-04). Deploying the
/// prerequisites through it makes their addresses a function of (factory, salt, bytecode) only — the
/// same on Testnet 5 and mainnet, whoever sends the transaction.
export const SAFE_SINGLETON_FACTORY = "0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7";
export const SAFE_SINGLETON_FACTORY_RUNTIME_CODE =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
export const SAFE_SINGLETON_FACTORY_CODEHASH = "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989";

/// The one CREATE2 salt for all three prerequisites: ASCII "efs-chain-prerequisites-v1", zero-padded
/// on the right to 32 bytes. Changing it moves EAS, SchemaRegistry and CreateX, and with CreateX
/// every EFS proxy address and schema UID.
export const PREREQUISITE_SALT = "0x6566732d636861696e2d707265726571756973697465732d7631000000000000";

// keccak256 of the exact creation bytecode the prerequisites task may deploy. A pin, so a package
// bump or a wrong file cannot silently put different code under every EFS schema.

/// EAS 0.26 as deployed on Sepolia: `bytecode` of
/// @ethereum-attestation-service/eas-contracts/deployments/sepolia/EAS.json (constructor argument,
/// the registry address, is appended at deploy time). Equals the input of the Sepolia creation
/// transaction 0x3bf3cf413a67070229f435645c00e0902b1be926157500d8d474ff8e96c5dffc minus that argument.
export const EAS_INITCODE_HASH = "0x0b7d76e8983ac7023dad539878963d75fadf4f37bd07a25008a6b02d54c35bc4";

/// SchemaRegistry as deployed on Sepolia: `bytecode` of
/// @ethereum-attestation-service/eas-contracts/deployments/sepolia/SchemaRegistry.json. Equals the
/// input of the Sepolia creation transaction
/// 0x731c2d25800a3e44a5f080d9acf8079949991271a9ae52c470662fe96835d667.
export const SCHEMA_REGISTRY_INITCODE_HASH = "0x5e7d69e8acf2c2d1134aa49baa8d177fc4bc9302f5ad5b16a392b6a1bc95ae74";

/// CreateX creation bytecode (12,054 bytes): the input of the canonical deployment transaction,
/// identical on every chain. On Sepolia that is
/// 0xd077954e1d3e26e0c8fd4c74a369e64f9fb90879dd6d3a62e515431eeb028748 (block 4,916,825, sender
/// 0xeD456e05CaAb11d66C4c797dD6c1D6f9A7F352b5, nonce 0). The bytecode itself is NOT in this repo or
/// its dependencies (CreateX is AGPL-3.0); the operator supplies it as a file and the task checks it
/// against this hash.
export const CREATEX_INITCODE_HASH = "0x12ec861579b63a3ab9db3b5a23c57d56402ad3061475b088f17054e2f2daf22f";
