// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IDepthSource, DepthReport} from "./IDepthSource.sol";

/// @title IsobathRiskEngine — size- and depth-aware loan limits
/// @notice Mirrors js/risk.js. All quantities in basis points (1e4 = 100%) or USDC 6-decimals.
///   chunk     = κ · depth(bonus/2)
///   n         = ceil(size / chunk)                     unwind(min) = horizon + 60·(n−1)/refills
///   impact    = s(min(size, chunk)) + (n−1)·ρ·s(chunk)  s() estimated from the band curve
///   LT        = 1 − bonus − impact
///   buffer    = max(z·σ1m·√unwind, tailPerHour·√(unwind/60))
///   LTV       = min(maxLtv, LT − buffer)
///   collateralCap = chunk · refills · unwindHours
/// On-chain impact uses the six depth bands: the worst price needed to fill `size` is interpolated between bands,
/// and the average impact is taken as half of it (linear book between bands). The client uses the full book.
/// V3 (bug-bounty reports of 3 Dec 2026):
///   • LT floor (Kirito): the liquidation threshold never drops below LT_FLOOR_BPS, so appreciation plus a thin book
///     cannot make a heavily overcollateralised loan liquidatable. LTV is still computed from the unfloored LT, so the
///     floor never lets anyone borrow more.
///   • Rounding (ronaldddfrm): impact and buffer round up and keep precision until the last step (LTV can only be
///     understated by rounding, never overstated).
///   • setParams bounds the liquidation bonus (governance item planned since 2 Dec).
///   • Band interpolation at the chunk point is neutralised keeper-side (the 500 bps band is capped so the
///     interpolated depth at bonus/2 never exceeds the real depth).
/// V4 (bug-bounty reports of 3 Dec 2026, after v3):
///   • Quote.rawLtBps exposes the unfloored threshold, so the market's oversized-withdrawal check never relies on the
///     floor (Saroka).
///   • For a position above one chunk, impact is at least the direct impact of selling the whole size, so a book
///     smaller than the position is seen (cmiiw).
///   • unwindMin, the tail radicand and the square roots round up, so rounding can only understate LTV (Saroka).
/// V5 (bug-bounty reports of 3–4 Dec 2026, on v4):
///   • The full-size impact no longer jumps to 100% when a position exceeds the book within 500 bps by one unit: the
///     part the book can fill is priced at the book's impact and only the unfillable remainder at 100%, so the
///     threshold is continuous in reported depth (Revly Rotty; also the withdrawal freezes reported by thisALL and others).
///   • With no reported depth (chunk 0) the liquidation threshold keeps the 50% floor instead of reading 0; LTV stays 0
///     and the market still refuses solvent liquidations with NoDepth (RoadtoRich).
contract IsobathRiskEngine {
    struct Params {
        uint16 bonusBps; uint16 horizonMin; uint16 zE2; uint16 kappaBps;
        uint16 refillsPerHour; uint16 unwindHours; uint16 maxLtvBps; uint16 permanentBps; uint32 maxSizeChunks;
    }
    struct Quote { uint256 chunkUsd; uint256 n; uint256 unwindMin; uint256 impactBps; uint256 ltBps; uint256 bufferBps; uint256 ltvBps; uint256 rawLtBps; }

    uint16[6] internal BANDS = [uint16(10), 25, 50, 100, 200, 500];
    uint256 public constant LT_FLOOR_BPS = 5000;
    uint256 public constant MAX_BONUS_BPS = 1000;
    address public immutable governance;
    IDepthSource public source;
    mapping(bytes32 => Params) public params;

    event ParamsSet(bytes32 indexed market, Params p);
    event SourceSet(address indexed source);
    error NotGovernance(); error UnknownMarket();

    constructor(address governance_, IDepthSource source_) { governance = governance_; source = source_; }
    modifier onlyGov() { if (msg.sender != governance) revert NotGovernance(); _; }
    function setParams(bytes32 market, Params calldata p) external onlyGov { require(p.maxLtvBps <= 9500 && p.kappaBps <= 10_000 && p.refillsPerHour > 0 && p.bonusBps <= MAX_BONUS_BPS && p.permanentBps <= 10_000); params[market] = p; emit ParamsSet(market, p); }
    /// Switch KeeperDepthSource -> PrecompileDepthSource without touching markets.
    function setSource(IDepthSource s) external onlyGov { source = s; emit SourceSet(address(s)); }

    function report(bytes32 market) public view returns (DepthReport memory) { return source.latest(market); }

    /// Bid depth (USDC e6) within `bps` of mid, linearly interpolated between bands.
    function depthAt(DepthReport memory r, uint256 bps) public view returns (uint256) {
        uint256 prevB; uint256 prevD;
        for (uint256 i; i < 6; i++) {
            uint256 b = BANDS[i];
            uint256 d = r.bidDepthUsdE6[i]; if (d < prevD) d = prevD;   // R-05: a malformed (non-cumulative) report must not revert
            if (bps <= b) return prevD + (d - prevD) * (bps - prevB) / (b - prevB);
            prevB = b; prevD = d;
        }
        return prevD; // beyond the last band: no extra depth assumed
    }

    /// Average sell impact (bps) for `sizeUsd`, from the band curve. Returns 10_000 if the book can't fill it within 500 bps.
    function impactBps(DepthReport memory r, uint256 sizeUsd) public view returns (uint256) {
        uint256 prevB; uint256 prevD;
        for (uint256 i; i < 6; i++) {
            uint256 b = BANDS[i];
            uint256 d = r.bidDepthUsdE6[i]; if (d < prevD) d = prevD;   // R-05
            if (sizeUsd <= d) {
                // V3: worst/2 rounded up in one step (no intermediate floor)
                uint256 dd = d - prevD == 0 ? 1 : d - prevD;
                return _ceilDiv(prevB * dd + (b - prevB) * (sizeUsd - prevD), 2 * dd);
            }
            prevB = b; prevD = d;
        }
        return 10_000;
    }

    function quote(bytes32 market, uint256 sizeUsd) public view returns (Quote memory q) {
        Params memory p = params[market];
        if (p.refillsPerHour == 0) revert UnknownMarket();
        DepthReport memory r = source.latest(market);
        q.chunkUsd = depthAt(r, p.bonusBps / 2) * p.kappaBps / 10_000;
        if (q.chunkUsd == 0) { q.ltBps = LT_FLOOR_BPS; return q; }   // no depth: LTV 0, floored threshold (V5)
        q.n = sizeUsd == 0 ? 1 : (sizeUsd + q.chunkUsd - 1) / q.chunkUsd;
        // R-04: a position too large to unwind gets LTV 0 (no new borrowing), but keeps a real liquidation threshold,
        // so a depth drop or a price rise cannot make a healthy loan instantly liquidatable.
        bool tooLarge = q.n > p.maxSizeChunks;
        q.unwindMin = p.horizonMin + _ceilDiv(60 * (q.n - 1), p.refillsPerHour);   // V4: rounded up
        uint256 sC = impactBps(r, q.chunkUsd);
        q.impactBps = (sizeUsd <= q.chunkUsd ? impactBps(r, sizeUsd) : sC + _ceilDiv((q.n - 1) * p.permanentBps * sC, 10_000));
        if (sizeUsd > q.chunkUsd) {                                   // V4: never below the direct impact of the whole size
            uint256 direct = _directImpact(r, sizeUsd);               // V5: continuous at the edge of the book
            if (direct > q.impactBps) q.impactBps = direct;
        }
        uint256 cost = uint256(p.bonusBps) + q.impactBps;
        q.ltBps = cost >= 10_000 ? 0 : 10_000 - cost;
        // z·σ·√t: sigma in bp·1e-2, z in 1e-2 → bps. V3: √ taken at 1e-6 precision and the result rounded up.
        uint256 gauss = _ceilDiv(uint256(p.zE2) * r.sigma1mBpsE2 * _sqrtUp(q.unwindMin * 1e12), 1e6 * 1e4);
        uint256 tail = _ceilDiv(uint256(r.tailBpsPerHour) * _sqrtUp(_ceilDiv(q.unwindMin * 1e12, 60)), 1e6);
        q.bufferBps = gauss > tail ? gauss : tail;
        uint256 l = q.ltBps > q.bufferBps ? q.ltBps - q.bufferBps : 0;
        q.ltvBps = tooLarge ? 0 : (l > p.maxLtvBps ? p.maxLtvBps : l);
        // V3: LT floor (after LTV, which keeps using the unfloored threshold). V4: the unfloored value stays readable.
        q.rawLtBps = q.ltBps;
        if (q.ltBps < LT_FLOOR_BPS) q.ltBps = LT_FLOOR_BPS;
    }

    function caps(bytes32 market) external view returns (uint256 collateralCapUsd, uint256 hourlyCapacityUsd, uint256 chunkUsd) {
        Params memory p = params[market];
        DepthReport memory r = source.latest(market);
        chunkUsd = depthAt(r, p.bonusBps / 2) * p.kappaBps / 10_000;
        hourlyCapacityUsd = chunkUsd * p.refillsPerHour;
        collateralCapUsd = hourlyCapacityUsd * p.unwindHours;
    }

    /// V5: average impact of selling `sizeUsd` at once. What the book can fill within 500 bps is priced from the band
    /// curve; only the remainder beyond the whole reported book is priced at 100%. Equal to impactBps() while the book
    /// can fill the size, and continuous (no jump) when the size first exceeds the book.
    function _directImpact(DepthReport memory r, uint256 sizeUsd) internal view returns (uint256) {
        uint256 book;
        for (uint256 i; i < 6; i++) { uint256 d = r.bidDepthUsdE6[i]; if (d > book) book = d; }   // R-05: cumulative max
        if (sizeUsd <= book) return impactBps(r, sizeUsd);
        if (book == 0) return 10_000;
        return _ceilDiv(book * impactBps(r, book) + (sizeUsd - book) * 10_000, sizeUsd);
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) { return a == 0 ? 0 : (a - 1) / b + 1; }
    function _sqrtUp(uint256 x) internal pure returns (uint256 y) { y = _sqrt(x); if (y * y < x) y += 1; }

    function _sqrt(uint256 x) internal pure returns (uint256 y) {
        if (x == 0) return 0;
        y = x; uint256 z = (x + 1) / 2;
        while (z < y) { y = z; z = (x / z + z) / 2; }
    }
}
