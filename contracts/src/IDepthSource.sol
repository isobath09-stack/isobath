// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice One market's liquidity snapshot. Produced today by a keeper from Hyperliquid's public book,
///         later read directly from Elysium's HyperCore read precompile. The risk engine only sees this struct.
struct DepthReport {
    uint64 timestamp;          // when the report was produced (Elysium seconds)
    uint64 hcTime;             // HyperCore time of the underlying book snapshot (ms)
    uint128 priceE8;           // reference price, USD with 8 decimals (method chosen per market: mid/TWAP/VWAP/depth-weighted)
    uint32 sigma1mBpsE2;       // stdev of 1-minute log returns, in hundredths of a bp
    uint32 tailBpsPerHour;     // worst observed fall over any 60-minute window in the last 7 days, bps
    uint128[6] bidDepthUsdE6;  // resting bid notional within 10, 25, 50, 100, 200, 500 bps of mid (USDC 6 decimals), venue-aggregated
}

interface IDepthSource {
    /// @dev MUST revert if no report exists or it is older than the source's freshness bound.
    function latest(bytes32 market) external view returns (DepthReport memory);
}
