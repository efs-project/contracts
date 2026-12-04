# EFS v1 on Humanode — runbook

**Status: not deployed.** Everything below was rehearsed on a local Shanghai anvil that mimics
Humanode (`packages/hardhat/scripts/humanodeLocalChain.ts`), not on Humanode itself. A real deploy
needs James's yes.

## How Humanode differs from Sepolia

|                              | Humanode                                                                                | What the deploy does about it                                                                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chain ids                    | 14853 (Testnet 5), 5234 (mainnet)                                                       | Accepted only once the prerequisites exist (below).                                                                                                                                         |
| EVM                          | Shanghai                                                                                | v1 compiles for paris, so it runs unchanged.                                                                                                                                                |
| Fee                          | Base fee fixed at 715,000 gwei on 2026-12-04; it has changed at runtime upgrades before | Re-read it before quoting a cost. Bid exactly the base fee: the node's fee quotes are lower and a transaction priced from them is never mined.                                              |
| Gas per transaction          | 52,000,000                                                                              | The deploy caps every transaction at 48,000,000 (`packages/hardhat/gasCap.ts`), because estimates can overshoot by about 10%. A signed transaction above that is refused before it is sent. |
| Logs                         | `eth_getLogs` over a wide range times out (about 10 s)                                  | The Explorer's file browser uses no logs. The block-explorer pages' log tabs will fail.                                                                                                     |
| EAS, SchemaRegistry, CreateX | None                                                                                    | `deploy:chain-prereqs` deploys them through the Safe singleton factory (CREATE2, fixed salt), so they get the same addresses on both chains.                                                |
| Safe                         | Testnet 5 has the Safe 1.3.0 singletons; mainnet has none                               | The Safe-native ceremony is refused; the EOA path is the only one. See Ownership.                                                                                                           |

## Steps (from `packages/hardhat`)

1. Save CreateX's creation code (it is not in the repo), checked against a pinned hash:
   `cast tx 0xd077954e1d3e26e0c8fd4c74a369e64f9fb90879dd6d3a62e515431eeb028748 input --rpc-url <Sepolia RPC> > deploy-state/createx-initcode.hex`
2. `yarn hardhat deploy:chain-prereqs --network <net>` — SchemaRegistry, EAS and CreateX.
3. `EFS_EOA_CEREMONY=1 yarn deploy --network <net>` — the EOA path. It registers ANCHOR and
   bootstraps the root in separate transactions; anyone who attests a root in between makes the
   bootstrap revert, and the deployment must be redone. The switch says the operator accepts that.
   The bootstrap also authors `/tags/system`, the tag the Explorer puts on Overview READMEs.
4. `yarn hardhat run scripts/humanodeReadback.ts --network <net>` — read-only check of code, owners,
   schemas, anchors and the deploy's own transactions.

On a chain without a real network entry, add one to `hardhat.config.ts` first, with a fixed legacy
`gasPrice` equal to the base fee.

## Ownership

Eleven owner roles: the eight ProxyAdmins, and EFSIndexer, MirrorResolver and SystemAccount.
`transferOwnership` is one step with no undo.

- `EFS_SAFE_ADDRESS` unset: the deployer EOA keeps all eleven. An empty value is refused.
- `EFS_SAFE_ADDRESS=<Safe>`: checked before the first transaction (code, `getOwners()`,
  `getThreshold()`), and every role moves to it at the end of the deploy.
- Later, from the deployer's key: `yarn ownership:transfer --network <net>` with
  `EFS_TRANSFER_TO=<Safe>` and `EFS_TRANSFER_EXPECT_THRESHOLD=<n>`. It refuses a target with no
  code, one that is not a Safe, and a threshold other than the one given; prints the Safe's owners,
  threshold and singleton and every owner before and after; and sends nothing but the eleven
  transfers. Without `EFS_TRANSFER_SEND=1` it is a dry run. Re-running it sends only what is left.

Safe 1.4.1 deployed through the Safe singleton factory lands at its canonical addresses on both
chains.

## Cost (local rehearsal, 2026-12-04, at 715,000 gwei)

|                                                             | transactions |        gas |        HMND |
| ----------------------------------------------------------- | -----------: | ---------: | ----------: |
| Prerequisites                                               |            3 |  7,425,359 |    5,309.13 |
| Core (incl. bootstrap 9,753,444 and smoke)                  |           40 | 35,592,757 |   25,448.82 |
| Views                                                       |            3 |  8,744,163 |    6,252.08 |
| **Deploy total**                                            |           46 | 51,762,279 |   37,010.03 |
| Ownership transfer to a Safe                                |           11 |    329,524 |      235.61 |
| One ~30-byte file (store, anchors, mirror, properties, TAG) |           10 |  7,002,640 | about 5,007 |

The EFS proxy addresses and schema UIDs depend on the deployer's address; the three prerequisite
addresses do not.
