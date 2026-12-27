// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Stands in for the OP Stack's GasPriceOracle predeploy in the browser-deploy refund test.
/// It quotes a fixed data fee; the local chain never charges it.
contract MockOpGasPriceOracle {
    function getL1Fee(bytes memory) external pure returns (uint256) {
        return 1e12;
    }
}
