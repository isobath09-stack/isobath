// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IDepthSource, DepthReport} from "./IDepthSource.sol";

/// @title PrecompileDepthSource — direct HyperCore reads on Elysium (NOT AVAILABLE YET)
/// @notice Elysium's docs describe a chain-native HyperCore read precompile (orderbooks at chosen granularity, oracle/mark/spot
///         prices, balances and positions, and computed aggregates such as depth within ±bps and expected slippage for a size),
///         shipping in an ArbOS upgrade about four weeks after mainnet, with sequencer-attested data and 150–350 ms freshness.
///         Its address and ABI are not published at the time of writing, so this adapter deliberately reverts.
///         When Kinetiq publishes them: implement `_read` against the real interface, keep the DepthReport shape,
///         enforce a freshness bound against the HyperCore block time it returns, and point markets at this source.
contract PrecompileDepthSource is IDepthSource {
    error PrecompileNotAvailable();
    address public immutable precompile;      // set at deployment once the address is public
    mapping(bytes32 => string) public coinOf; // market => HyperCore asset name

    constructor(address precompile_) { precompile = precompile_; }

    function latest(bytes32 market) external view returns (DepthReport memory) {
        if (precompile == address(0)) revert PrecompileNotAvailable();
        return _read(market);
    }

    function _read(bytes32) internal view virtual returns (DepthReport memory) {
        revert PrecompileNotAvailable();   // replace with real precompile calls when the interface is published
    }
}
