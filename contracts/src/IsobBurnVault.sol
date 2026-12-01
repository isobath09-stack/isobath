// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title IsobBurnVault — permanent burn address for $ISOB.
/// @notice The $ISOB token contract rejects transfers to address(0) and 0xdEaD, so this contract is the burn address.
///         It has NO functions, NO owner and NO fallback: nothing can ever move tokens out of it.
///         Any token sent here is gone forever.
contract IsobBurnVault {}
