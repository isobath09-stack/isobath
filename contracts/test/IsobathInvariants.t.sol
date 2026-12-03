// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Property-based invariant + fuzz suite for Isobath (market v10, risk engine v2, oracle).
// Contributed by Conan during the 3 Dec 2026 bug bounty; adapted to market v10.
// Drop into contracts/test/ and run:
//     forge test --mc IsobathInvariants        # invariant campaign
//     forge test --mc IsobathFuzzRegression     # targeted fuzz / regression
// Names are prefixed to avoid clashing with the existing Isobath.t.sol.

import {DepthReport, IDepthSource} from "../src/IDepthSource.sol";
import {KeeperDepthSource} from "../src/KeeperDepthSource.sol";
import {IsobathRiskEngine} from "../src/IsobathRiskEngine.sol";
import {IsobathMarket, IERC20} from "../src/IsobathMarket.sol";

interface IVm {
    function warp(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function expectRevert(bytes4) external;
}

/// Minimal ERC20 stand-in for USDC / WHYPE.
contract InvToken {
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    constructor(uint8 d) { decimals = d; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) { allowance[f][msg.sender]-=a; balanceOf[f]-=a; balanceOf[to]+=a; return true; }
}

/// Drives the market with bounded-random actions; records any property violation for the invariants to read.
contract InvHandler {
    IVm constant vm = IVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 constant M = keccak256("HYPE");
    uint256 constant KEEPER_PK = 0xA11CE;

    InvToken public usdc; InvToken public whype;
    KeeperDepthSource public src; IsobathRiskEngine public engine; IsobathMarket public market;
    address[] public actors;
    uint256 public price = 38e8;

    bool public bornLiquidatable;    // a >=$1 position was liquidatable immediately after a borrow
    bool public healthyLiquidated;   // liquidate() succeeded on a healthy position
    bool public liquidatorOverpaid;  // a liquidator got more collateral value than paid*(1+bonus)
    string public note;

    constructor(InvToken u, InvToken w, KeeperDepthSource s, IsobathRiskEngine e, IsobathMarket m, address[] memory a) {
        usdc = u; whype = w; src = s; engine = e; market = m; actors = a;
    }
    function actor(uint256 i) internal view returns (address) { return actors[i % actors.length]; }
    function _bnd(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) { return lo + (x % (hi - lo + 1)); }

    function _post(uint256 p) internal {
        DepthReport memory r;
        r.timestamp = uint64(block.timestamp); r.hcTime = uint64(block.timestamp * 1000); r.priceE8 = uint128(p);
        r.sigma1mBpsE2 = 1000; r.tailBpsPerHour = 150;
        r.bidDepthUsdE6 = [uint128(200_000e6), 500_000e6, 1_000_000e6, 2_000_000e6, 4_000_000e6, 8_000_000e6];
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        src.post(M, r, v, rs, ss);
    }
    function h_price(uint256 seed) public {
        vm.warp(block.timestamp + 1 + (seed % 120));
        uint256 lo = price - price * 1900 / 10000;         // <20% step (oracle breaker)
        uint256 hi = price + price * 1900 / 10000;
        uint256 p = _bnd(seed, lo, hi);
        if (p < 1e8) p = 1e8; if (p > 10_000e8) p = 10_000e8; // realistic band $1..$10k
        price = p; _post(p);
    }
    function h_warp(uint256 seed) public { vm.warp(block.timestamp + 1 + (seed % 200)); _post(price); }

    function h_supply(uint256 who, uint256 amt) public {
        address a = actor(who); amt = _bnd(amt, 1, 500_000e6); usdc.mint(a, amt);
        vm.startPrank(a); usdc.approve(address(market), type(uint256).max); try market.supply(amt) {} catch {} vm.stopPrank();
    }
    function h_withdraw(uint256 who, uint256 sh) public {
        address a = actor(who); uint256 bal = market.shares(a); if (bal == 0) return; sh = _bnd(sh, 1, bal);
        vm.prank(a); try market.withdraw(sh) {} catch {}
    }
    function h_deposit(uint256 who, uint256 amt) public {
        address a = actor(who); amt = _bnd(amt, 1, 2_000e18); whype.mint(a, amt);
        vm.startPrank(a); whype.approve(address(market), type(uint256).max); try market.deposit(amt) {} catch {} vm.stopPrank();
    }
    function h_borrow(uint256 who, uint256 amt) public {
        address a = actor(who); amt = _bnd(amt, 1, 200_000e6);
        vm.prank(a);
        try market.borrow(amt) {
            if (market.healthBps(a) < 10_000 && market.valueUsd(market.collateralOf(a)) >= 1e6) {
                bornLiquidatable = true; note = "born liquidatable (>= $1 collateral)";
            }
        } catch {}
    }
    function h_repay(uint256 who, uint256 amt) public {
        address a = actor(who); amt = _bnd(amt, 1, 400_000e6); usdc.mint(a, amt);
        vm.startPrank(a); usdc.approve(address(market), type(uint256).max); try market.repay(amt) {} catch {} vm.stopPrank();
    }
    function h_withdrawColl(uint256 who, uint256 amt) public {
        address a = actor(who); uint256 bal = market.collateralOf(a); if (bal == 0) return; amt = _bnd(amt, 1, bal);
        vm.prank(a); try market.withdrawCollateral(amt) {} catch {}
    }
    function h_liquidate(uint256 who, uint256 victim, uint256 maxRepay) public {
        address liq = actor(who); address v = actor(victim); if (v == liq) return;
        maxRepay = _bnd(maxRepay, 1, 400_000e6);
        uint256 hbBefore = market.healthBps(v);
        (uint16 bonusBps,,,,,,,,) = engine.params(M);
        usdc.mint(liq, maxRepay + 1_000_000e6);
        vm.startPrank(liq); usdc.approve(address(market), type(uint256).max);
        uint256 wBefore = whype.balanceOf(liq); uint256 uBefore = usdc.balanceOf(liq);
        try market.liquidate(v, maxRepay) {
            uint256 seized = whype.balanceOf(liq) - wBefore;
            uint256 paid = uBefore - usdc.balanceOf(liq);
            if (hbBefore >= 10_000) { healthyLiquidated = true; note = "healthy position liquidated"; }
            uint256 seizedVal = seized * price / 1e2 / 1e18;                 // USDC e6
            uint256 maxFair = paid * (10_000 + uint256(bonusBps)) / 10_000 + 2;
            if (seizedVal > maxFair) { liquidatorOverpaid = true; note = "liquidator extracted more than bonus"; }
        } catch {}
        vm.stopPrank();
    }
}

contract IsobathInvariants {
    IVm constant vm = IVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 constant M = keccak256("HYPE");
    uint256 constant KEEPER_PK = 0xA11CE;

    InvToken usdc; InvToken whype;
    KeeperDepthSource src; IsobathRiskEngine engine; IsobathMarket market;
    InvHandler handler;
    address[] actors;

    function setUp() public {
        vm.warp(1_000_000);
        usdc = new InvToken(6); whype = new InvToken(18);
        src = new KeeperDepthSource(address(this), 300, 2000);
        src.setKeeper(vm.addr(KEEPER_PK), true);
        engine = new IsobathRiskEngine(address(this), IDepthSource(address(src)));
        engine.setParams(M, IsobathRiskEngine.Params({ bonusBps: 500, horizonMin: 30, zE2: 233, kappaBps: 10,
            refillsPerHour: 4, unwindHours: 4, maxLtvBps: 8000, permanentBps: 5000, maxSizeChunks: 64 }));
        market = new IsobathMarket(IERC20(address(whype)), IERC20(address(usdc)), engine, M, address(this), 1e30, 1e30);
        market.setGuard(true, 1e30, 1e30);
        DepthReport memory r;
        r.timestamp = uint64(block.timestamp); r.hcTime = uint64(block.timestamp*1000); r.priceE8 = 38e8;
        r.sigma1mBpsE2 = 1000; r.tailBpsPerHour = 150;
        r.bidDepthUsdE6 = [uint128(200_000e6),500_000e6,1_000_000e6,2_000_000e6,4_000_000e6,8_000_000e6];
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        src.post(M, r, v, rs, ss);
        for (uint160 i = 1; i <= 4; i++) actors.push(address(0x2000 + i));
        handler = new InvHandler(usdc, whype, src, engine, market, actors);
    }
    function targetContracts() public view returns (address[] memory t) { t = new address[](1); t[0] = address(handler); }

    function invariant_usdcSolvency() public view {
        require(usdc.balanceOf(address(market)) == market.cash(), "USDC balance != cash");
    }
    function invariant_collateralBacked() public view {
        require(whype.balanceOf(address(market)) == market.totalCollateral(), "collateral token != totalCollateral");
    }
    function invariant_debtSum() public view {
        uint256 s; for (uint256 i; i < actors.length; i++) s += market.scaledDebtOf(actors[i]);
        require(s == market.totalScaledDebt(), "scaled-debt sum != total");
    }
    function invariant_shareSum() public view {
        uint256 s; for (uint256 i; i < actors.length; i++) s += market.shares(actors[i]);
        require(s == market.totalShares(), "share sum != total");
    }
    function invariant_noBornLiquidatable() public view { require(!handler.bornLiquidatable(), "BORN LIQUIDATABLE"); }
    function invariant_noHealthyLiquidated() public view { require(!handler.healthyLiquidated(), "HEALTHY LIQUIDATED"); }
    function invariant_noLiquidatorOverpay() public view { require(!handler.liquidatorOverpaid(), "LIQUIDATOR OVERPAID"); }
}
/// Targeted fuzz + regression tests (bounded, deterministic where noted).
contract IsobathFuzzRegression {
    IVm constant vm = IVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 constant M = keccak256("HYPE");
    uint256 constant KEEPER_PK = 0xA11CE;
    address constant LENDER = address(0x1001);

    InvToken usdc; InvToken whype;

    function _env() internal returns (KeeperDepthSource s2, IsobathRiskEngine e2, IsobathMarket m2) {
        s2 = new KeeperDepthSource(address(this), 1e12, 100000);
        s2.setKeeper(vm.addr(KEEPER_PK), true);
        e2 = new IsobathRiskEngine(address(this), IDepthSource(address(s2)));
        e2.setParams(M, IsobathRiskEngine.Params({ bonusBps: 500, horizonMin: 30, zE2: 233, kappaBps: 10,
            refillsPerHour: 4, unwindHours: 4, maxLtvBps: 8000, permanentBps: 5000, maxSizeChunks: 64 }));
        m2 = new IsobathMarket(IERC20(address(whype)), IERC20(address(usdc)), e2, M, address(this), 1e30, 1e30);
        m2.setGuard(true, 1e30, 1e30);
    }
    function _post(KeeperDepthSource s2, uint256 p) internal {
        vm.warp(block.timestamp + 1);
        DepthReport memory r; r.timestamp=uint64(block.timestamp); r.hcTime=uint64(block.timestamp*1000); r.priceE8=uint128(p);
        r.sigma1mBpsE2=1000; r.tailBpsPerHour=150; r.bidDepthUsdE6=[uint128(200_000e6),500_000e6,1_000_000e6,2_000_000e6,4_000_000e6,8_000_000e6];
        (uint8 v,bytes32 rs,bytes32 ss)=vm.sign(KEEPER_PK, s2.digest(M,r)); s2.post(M,r,v,rs,ss);
    }

    function setUp() public { vm.warp(1_000_000); usdc = new InvToken(6); whype = new InvToken(18); }

    /// A freshly opened position (deposit + a bounded borrow) must never be liquidatable the instant it is created.
    function testFuzz_neverBornLiquidatable(uint256 p, uint256 coll, uint256 borrowAmt) public {
        p = 1e8 + (p % (100_000e8 - 1e8));              // $1 .. $100,000
        coll = 1e15 + (coll % (5_000e18));              // 0.001 .. ~5000 WHYPE
        (KeeperDepthSource s2, IsobathRiskEngine e2, IsobathMarket m2) = _env();
        _post(s2, p);
        usdc.mint(LENDER, 1e18); vm.startPrank(LENDER); usdc.approve(address(m2), type(uint256).max); m2.supply(1e12); vm.stopPrank();
        address B = address(0x1002);
        whype.mint(B, coll);
        vm.startPrank(B); whype.approve(address(m2), type(uint256).max); usdc.approve(address(m2), type(uint256).max);
        try m2.deposit(coll) {} catch { vm.stopPrank(); return; }
        uint256 v = m2.valueUsd(coll);
        IsobathRiskEngine.Quote memory q = e2.quote(M, v);
        if (v == 0 || q.ltvBps == 0) { vm.stopPrank(); return; }
        uint256 maxBorrow = v * q.ltvBps / 10_000;
        borrowAmt = 1 + (borrowAmt % (maxBorrow == 0 ? 1 : maxBorrow));
        try m2.borrow(borrowAmt) { require(m2.healthBps(B) >= 10_000, "BORN LIQUIDATABLE"); } catch {}
        vm.stopPrank();
    }

    /// Dust regression (Conan, 3 Dec): with 2 micro-USDC of collateral, a 1 micro-USDC loan used to be recorded as 2
    /// (rounded up) and open below 100%. Since market v10, borrow() checks the rounded-up debt, so it reverts.
    function test_dustBorrowCannotOpenBelowThreshold() public {
        (KeeperDepthSource s2, IsobathRiskEngine e2, IsobathMarket m2) = _env(); e2;
        _post(s2, 38e8);                                   // warps +1s so the first accrual lifts debtIndex > 1e18
        usdc.mint(LENDER, 1e18);
        vm.startPrank(LENDER); usdc.approve(address(m2), type(uint256).max); m2.supply(1_000_000e6); vm.stopPrank();
        address B = address(0xB0B);
        uint256 coll = 78_536_544_841;                      // ~7.85e-8 WHYPE -> valueUsd == 2 micro-USDC at $38
        whype.mint(B, coll);
        vm.startPrank(B); whype.approve(address(m2), type(uint256).max); usdc.approve(address(m2), type(uint256).max);
        m2.deposit(coll);
        require(m2.valueUsd(coll) == 2, "setup: collateral value should be 2 micro-USDC");
        vm.expectRevert(IsobathMarket.AboveLtv.selector);
        m2.borrow(1);
        vm.stopPrank();
    }
}
