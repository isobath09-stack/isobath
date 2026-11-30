// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IDepthSource, DepthReport} from "./IDepthSource.sol";

/// @title KeeperDepthSource — EIP-712 signed depth reports (works today)
/// @notice Allowlisted keepers read Hyperliquid's public order book off-chain, reduce it to a DepthReport and sign it.
///         Anyone may relay a signed report; reads are plain view calls (no per-read cost beyond the SLOADs).
///         Trust: the keeper set. Replace with PrecompileDepthSource once Elysium's HyperCore read precompile is live.
contract KeeperDepthSource is IDepthSource {
    bytes32 private constant REPORT_TYPEHASH = keccak256(
        "DepthReport(bytes32 market,uint64 timestamp,uint64 hcTime,uint128 priceE8,uint32 sigma1mBpsE2,uint32 tailBpsPerHour,uint128[6] bidDepthUsdE6)"
    );
    bytes32 public immutable DOMAIN_SEPARATOR;

    address public governance;
    uint64 public maxAge;                    // seconds a report stays usable
    uint32 public maxPriceJumpBps;           // circuit breaker between consecutive reports
    mapping(address => bool) public isKeeper;
    mapping(bytes32 => DepthReport) internal reports;

    event ReportPosted(bytes32 indexed market, address indexed keeper, uint64 timestamp, uint128 priceE8);
    event KeeperSet(address keeper, bool allowed);

    error NotGovernance(); error UnknownKeeper(); error Stale(); error NotNewer(); error BadSignature(); error PriceJump(); error NoReport();

    constructor(address governance_, uint64 maxAge_, uint32 maxPriceJumpBps_) {
        governance = governance_; maxAge = maxAge_; maxPriceJumpBps = maxPriceJumpBps_;
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Isobath KeeperDepthSource"), keccak256("1"), block.chainid, address(this)));
    }

    modifier onlyGov() { if (msg.sender != governance) revert NotGovernance(); _; }
    function setKeeper(address k, bool ok) external onlyGov { isKeeper[k] = ok; emit KeeperSet(k, ok); }
    function setParams(uint64 maxAge_, uint32 maxJump_) external onlyGov { maxAge = maxAge_; maxPriceJumpBps = maxJump_; }
    function setGovernance(address g) external onlyGov { governance = g; }

    function digest(bytes32 market, DepthReport calldata r) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(REPORT_TYPEHASH, market, r.timestamp, r.hcTime, r.priceE8, r.sigma1mBpsE2,
            r.tailBpsPerHour, keccak256(abi.encodePacked(r.bidDepthUsdE6))));
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash));
    }

    function post(bytes32 market, DepthReport calldata r, uint8 v, bytes32 rs, bytes32 ss) external {
        address signer = ecrecover(digest(market, r), v, rs, ss);
        if (signer == address(0)) revert BadSignature();
        if (!isKeeper[signer]) revert UnknownKeeper();
        if (r.timestamp + maxAge < block.timestamp || r.timestamp > block.timestamp + 5) revert Stale();
        DepthReport storage prev = reports[market];
        if (r.timestamp <= prev.timestamp) revert NotNewer();
        if (prev.priceE8 != 0) {
            uint256 a = r.priceE8 > prev.priceE8 ? r.priceE8 - prev.priceE8 : prev.priceE8 - r.priceE8;
            if (a * 10_000 > uint256(prev.priceE8) * maxPriceJumpBps) revert PriceJump();
        }
        DepthReport storage s = reports[market];
        s.timestamp = r.timestamp; s.hcTime = r.hcTime; s.priceE8 = r.priceE8;
        s.sigma1mBpsE2 = r.sigma1mBpsE2; s.tailBpsPerHour = r.tailBpsPerHour;
        for (uint256 i; i < 6; i++) s.bidDepthUsdE6[i] = r.bidDepthUsdE6[i];
        emit ReportPosted(market, signer, r.timestamp, r.priceE8);
    }

    function latest(bytes32 market) external view returns (DepthReport memory r) {
        r = reports[market];
        if (r.timestamp == 0) revert NoReport();
        if (r.timestamp + maxAge < block.timestamp) revert Stale();
    }
}
