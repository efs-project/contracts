import type { Hex } from "viem";

/**
 * True when `getBytecode` / `getCode` found contract code at the address.
 *
 * viem returns `undefined` for an address with no code (it turns the node's `"0x"` into `undefined`),
 * so a check for `"0x"` alone treats every empty address as deployed. Both shapes mean "no code".
 */
export const hasContractCode = (code: Hex | undefined): boolean => !!code && code !== "0x";
