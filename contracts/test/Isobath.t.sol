// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {DepthReport, IDepthSource} from "../src/IDepthSource.sol";
import {KeeperDepthSource} from "../src/KeeperDepthSource.sol";
import {IsobathRiskEngine} from "../src/IsobathRiskEngine.sol";
import {IsobathMarket, IERC20} from "../src/IsobathMarket.sol";
import {TokenLock, IERC20Min} from "../src/TokenLock.sol";

/// Foundry cheatcodes (no forge-std dependency needed).
interface Vm {
    function warp(uint256) external;
    function startPrank(address) external;
    function stopPrank() external;
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function expectRevert(bytes4) external;
}

/// Minimal ERC20 for tests only (stands in for USDC and WHYPE).
contract TestToken {
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    constructor(uint8 d) { decimals = d; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}

/// End-to-end tests: signed depth reports -> risk engine -> lending market.
/// Scenario: HYPE at $38, a thin book so one liquidation chunk is about $4.7K.
contract IsobathTest {
    bool public IS_TEST = true;
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    bytes32 constant M = keccak256("HYPE");
    uint256 constant KEEPER_PK = 0xA11CE;
    address constant LENDER = address(0x1001);
    address constant BORROWER = address(0x1002);
    address constant LIQUIDATOR = address(0x1003);

    TestToken usdc; TestToken whype;
    KeeperDepthSource src; IsobathRiskEngine engine; IsobathMarket market;

    function setUp() public {
        vm.warp(1_000_000);
        usdc = new TestToken(6); whype = new TestToken(18);
        src = new KeeperDepthSource(address(this), 300, 2000);          // reports valid 5 min, max 20% jump
        src.setKeeper(vm.addr(KEEPER_PK), true);
        engine = new IsobathRiskEngine(address(this), IDepthSource(address(src)));
        engine.setParams(M, IsobathRiskEngine.Params({ bonusBps: 500, horizonMin: 30, zE2: 233, kappaBps: 10,
            refillsPerHour: 4, unwindHours: 4, maxLtvBps: 8000, permanentBps: 5000, maxSizeChunks: 64 }));
        market = new IsobathMarket(IERC20(address(whype)), IERC20(address(usdc)), engine, M, address(this), 2_000_000e6, 1_000_000e6);
        market.setAllowed(LENDER, true); market.setAllowed(BORROWER, true);
        _post(38e8);

        usdc.mint(LENDER, 1_000_000e6); usdc.mint(LIQUIDATOR, 1_000_000e6); whype.mint(BORROWER, 10_000e18);
        vm.startPrank(LENDER); usdc.approve(address(market), type(uint256).max); market.supply(1_000_000e6); vm.stopPrank();
        vm.startPrank(BORROWER); whype.approve(address(market), type(uint256).max); usdc.approve(address(market), type(uint256).max); vm.stopPrank();
        vm.startPrank(LIQUIDATOR); usdc.approve(address(market), type(uint256).max); vm.stopPrank();
    }

    function _report(uint256 priceE8) internal view returns (DepthReport memory r) {
        r.timestamp = uint64(block.timestamp); r.hcTime = uint64(block.timestamp * 1000); r.priceE8 = uint128(priceE8);
        r.sigma1mBpsE2 = 1000; r.tailBpsPerHour = 150;
        r.bidDepthUsdE6 = [uint128(200_000e6), 500_000e6, 1_000_000e6, 2_000_000e6, 4_000_000e6, 8_000_000e6];
    }
    function _post(uint256 priceE8) internal {
        DepthReport memory r = _report(priceE8);
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        src.post(M, r, v, rs, ss);
    }

    /* ---------- oracle (KeeperDepthSource) ---------- */
    function test_reportIsReadable() public view {
        require(engine.report(M).priceE8 == 38e8, "price not stored");
    }
    function test_rejectsUnknownSigner() public {
        vm.warp(block.timestamp + 10);
        DepthReport memory r = _report(38e8);
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(0xBAD, src.digest(M, r));
        vm.expectRevert(KeeperDepthSource.UnknownKeeper.selector);
        src.post(M, r, v, rs, ss);
    }
    function test_staleReportBlocksReads() public {
        vm.warp(block.timestamp + 301);
        vm.expectRevert(KeeperDepthSource.Stale.selector);
        src.latest(M);
    }
    function test_priceJumpBreaker() public {
        vm.warp(block.timestamp + 10);
        DepthReport memory r = _report(20e8);                           // -47% in one step
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        vm.expectRevert(KeeperDepthSource.PriceJump.selector);
        src.post(M, r, v, rs, ss);
    }

    /* ---------- risk engine ---------- */
    function test_ltvCappedForSmallPosition() public view {
        require(engine.quote(M, 38_000e6).ltvBps == 8000, "small position should get max LTV");
    }
    function test_largerPositionNeedsMoreChunks() public view {
        IsobathRiskEngine.Quote memory a = engine.quote(M, 10_000e6);
        IsobathRiskEngine.Quote memory b = engine.quote(M, 200_000e6);
        require(b.n > a.n && b.unwindMin > a.unwindMin && b.bufferBps > a.bufferBps, "size should lengthen the unwind");
    }
    function test_tooLargeToUnwindGetsZero() public view {
        require(engine.quote(M, 1_000_000e6).ltvBps == 0, "beyond maxSizeChunks must be 0");
    }

    /* ---------- market ---------- */
    function test_borrowWithinLtv() public {
        vm.startPrank(BORROWER);
        market.deposit(1000e18);                                        // $38,000 of WHYPE
        market.borrow(30_000e6);                                        // 79% < 80%
        vm.stopPrank();
        require(usdc.balanceOf(BORROWER) == 30_000e6, "borrow not paid out");
    }
    function test_borrowAboveLtvReverts() public {
        vm.startPrank(BORROWER);
        market.deposit(1000e18);
        vm.expectRevert(IsobathMarket.AboveLtv.selector);
        market.borrow(31_000e6);                                        // 81.6% > 80%
        vm.stopPrank();
    }
    function test_depositCapFromDepth() public {
        (uint256 cap,,) = engine.caps(M);                               // about $74.7K for this thin book
        vm.startPrank(BORROWER);
        market.deposit(1000e18);
        vm.expectRevert(IsobathMarket.CapExceeded.selector);
        market.deposit(1000e18);                                        // total $76K > cap
        vm.stopPrank();
        require(cap > 38_000e6 && cap < 76_000e6, "unexpected cap");
    }
    function test_repayAndWithdraw() public {
        vm.startPrank(BORROWER);
        market.deposit(1000e18); market.borrow(10_000e6);
        market.repay(10_000e6);
        market.withdrawCollateral(1000e18);
        vm.stopPrank();
        require(whype.balanceOf(BORROWER) == 10_000e18, "collateral not returned");
    }
    function test_liquidationIsOneChunk() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        // HYPE -17%: below the liquidation threshold (LT 95%), still above 100% + bonus, so one chunk is liquidated (B-09)
        vm.warp(block.timestamp + 60); _post(3155e6);
        require(market.healthBps(BORROWER) < 10_000, "should be liquidatable");
        (,, uint256 chunk) = engine.caps(M);
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        vm.startPrank(LIQUIDATOR); market.liquidate(BORROWER, type(uint256).max); vm.stopPrank();
        uint256 repaid = before - usdc.balanceOf(LIQUIDATOR);
        require(repaid == chunk * 10_000 / 10_500, "must repay one chunk net of the bonus (V12)");
        require(whype.balanceOf(LIQUIDATOR) > 0, "liquidator got no collateral");
        require(market.debtOf(BORROWER) > 0, "a single call must not wipe a debt larger than one chunk");
    }
    /* ---------- guarded beta ---------- */
    function test_strangerCannotDeposit() public {
        address stranger = address(0xBEEF); whype.mint(stranger, 10e18);
        vm.startPrank(stranger); whype.approve(address(market), type(uint256).max);
        vm.expectRevert(IsobathMarket.NotAllowed.selector);
        market.deposit(1e18);
        vm.stopPrank();
    }
    function test_supplyCap() public {
        market.setGuard(false, 1_000_100e6, 1_000_000e6);              // 1,000,000 already supplied, room for 100 more
        usdc.mint(LENDER, 1_000e6);
        vm.startPrank(LENDER);
        market.supply(100e6);
        vm.expectRevert(IsobathMarket.CapExceeded.selector);
        market.supply(1e6);
        vm.stopPrank();
    }
    function test_collateralValueCap() public {
        market.setGuard(false, 2_000_000e6, 20_000e6);                 // $20K max collateral
        vm.startPrank(BORROWER);
        market.deposit(500e18);                                        // $19K ok
        vm.expectRevert(IsobathMarket.CapExceeded.selector);
        market.deposit(100e18);                                        // $22.8K > cap
        vm.stopPrank();
    }
    function test_withdrawStaysOpenWhenDisallowed() public {
        vm.startPrank(BORROWER); market.deposit(10e18); vm.stopPrank();
        market.setAllowed(BORROWER, false);
        vm.startPrank(BORROWER); market.withdrawCollateral(10e18); vm.stopPrank();
        require(whype.balanceOf(BORROWER) == 10_000e18, "exit must stay open");
    }
    function test_onlyOwnerSetsGuard() public {
        vm.startPrank(BORROWER);
        vm.expectRevert(IsobathMarket.NotOwner.selector);
        market.setGuard(true, 0, 0);
        vm.stopPrank();
    }

    function test_healthyCannotBeLiquidated() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Healthy.selector);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
    }

    /* ---------- internal security review: regression tests (see SECURITY-REVIEW.md) ---------- */
    function _repost(uint256 priceE8) internal { vm.warp(block.timestamp + 60); _post(priceE8); }
    function _postAt(uint256 t, uint256 priceE8) internal {
        DepthReport memory r = _report(priceE8);
        r.timestamp = uint64(t); r.hcTime = uint64(t * 1000);
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        src.post(M, r, v, rs, ss);
    }

    /// R-01: two borrowers, interest over several months, both repay in full: totalDebt must never underflow.
    function test_R01_fullRepayAfterInterestNeverUnderflows() public {
        address b2 = address(0x1004); market.setAllowed(b2, true);
        whype.mint(b2, 1_000e18); usdc.mint(BORROWER, 100_000e6); usdc.mint(b2, 100_000e6);
        vm.startPrank(b2); whype.approve(address(market), type(uint256).max); usdc.approve(address(market), type(uint256).max); vm.stopPrank();
        vm.startPrank(BORROWER); market.deposit(500e18); market.borrow(7_777_777_777); vm.stopPrank();
        vm.startPrank(b2); market.deposit(500e18); vm.stopPrank();
        // time is tracked in a local variable: with via_ir, block.timestamp can be read stale after vm.warp in a loop
        uint256 t = block.timestamp;
        for (uint256 i; i < 5; i++) {
            t += 3 days + 17; vm.warp(t); _postAt(t, 38e8);
            vm.startPrank(b2); market.borrow(1_234_567_891); vm.stopPrank();
        }
        t += 30 days + 5; vm.warp(t);
        vm.startPrank(BORROWER); market.repay(type(uint256).max); vm.stopPrank();
        vm.startPrank(b2); market.repay(type(uint256).max); vm.stopPrank();
        require(market.debtOf(BORROWER) == 0 && market.debtOf(b2) == 0, "debt left after full repay");
        require(market.totalDebt() <= 10, "totalDebt should be dust only");
    }

    /// R-02: first-depositor donation attack. The victim must keep (almost) all of their deposit.
    function test_R02_donationAttackDoesNotStealDeposits() public {
        IsobathMarket m = new IsobathMarket(IERC20(address(whype)), IERC20(address(usdc)), engine, M, address(this), type(uint256).max, type(uint256).max);
        m.setGuard(true, type(uint256).max, type(uint256).max);
        address attacker = address(0xA77); address victim = address(0x71C);
        usdc.mint(attacker, 10_001e6); usdc.mint(victim, 5_000e6);
        vm.startPrank(attacker);
        usdc.approve(address(m), type(uint256).max);
        m.supply(1);                                                   // 1 raw unit (0.000001 USDC)
        usdc.transfer(address(m), 10_000e6);                           // donation to inflate the share price
        vm.stopPrank();
        vm.startPrank(victim);
        usdc.approve(address(m), type(uint256).max);
        m.supply(5_000e6);
        m.withdraw(m.shares(victim));
        vm.stopPrank();
        require(usdc.balanceOf(victim) >= 4_990e6, "victim lost their deposit");
    }

    /// R-03: an underwater position is liquidated at a fair price and the leftover debt is written off.
    function test_R03_underwaterLiquidationIsFairAndBadDebtWrittenOff() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        _repost(31e8); _repost(25e8); _repost(20e8); _repost(16e8);   // -58% in four steps (each within the 20% breaker)
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        vm.startPrank(LIQUIDATOR);
        for (uint256 i; i < 20 && market.collateralOf(BORROWER) > 0; i++) market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
        uint256 spent = before - usdc.balanceOf(LIQUIDATOR);
        require(whype.balanceOf(LIQUIDATOR) * 16 / 1e12 >= spent, "liquidator paid more than the collateral is worth");
        require(market.collateralOf(BORROWER) == 0 && market.debtOf(BORROWER) == 0, "position not closed");
        require(market.totalDebt() <= 10, "bad debt still counted as an asset");
    }

    /// R-04: when a position grows past maxSizeChunks it may not borrow more, but it must not become liquidatable.
    function test_R04_tooLargeStillHasLiquidationThreshold() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        engine.setParams(M, IsobathRiskEngine.Params({ bonusBps: 500, horizonMin: 30, zE2: 233, kappaBps: 10,
            refillsPerHour: 4, unwindHours: 4, maxLtvBps: 8000, permanentBps: 5000, maxSizeChunks: 2 }));
        require(engine.quote(M, 38_000e6).ltvBps == 0, "too-large position must not borrow more");
        require(market.healthBps(BORROWER) >= 10_000, "healthy loan became liquidatable");
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Healthy.selector);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
    }

    /// R-05: a malformed report whose depth bands are not cumulative must not freeze the engine.
    function test_R05_nonCumulativeBandsDoNotRevert() public view {
        DepthReport memory r = _report(38e8);
        r.bidDepthUsdE6[2] = 100_000e6;                                // band 3 smaller than band 2
        require(engine.depthAt(r, 40) >= 500_000e6, "depth must not go backwards");
        engine.impactBps(r, 600_000e6);
    }

    /// R-06: ownership can never be sent to the zero address.
    function test_R06_setOwnerRejectsZero() public {
        vm.expectRevert(IsobathMarket.Zero.selector);
        market.setOwner(address(0));
    }

    /* ---------- TokenLock (generic time lock) ---------- */
    function test_TokenLock_blocksUntilDateThenPaysBeneficiary() public {
        TestToken tok = new TestToken(18);
        address ben = address(0xB0B);
        uint256 t0 = block.timestamp;
        TokenLock lock = new TokenLock(IERC20Min(address(tok)), ben, t0 + 180 days);
        tok.mint(address(lock), 1_000e18);
        vm.expectRevert(TokenLock.TooEarly.selector);
        lock.release();
        vm.warp(t0 + 180 days);
        lock.release();
        require(tok.balanceOf(ben) == 1_000e18 && lock.locked() == 0, "release failed");
    }

    /* ---------- bug bounty F-01 / F-02 (external report, 1 Dec 2026) ---------- */
    function _postZeroDepthAt(uint256 t, uint256 priceE8) internal {
        DepthReport memory r = _report(priceE8);
        r.timestamp = uint64(t); r.hcTime = uint64(t * 1000);
        r.bidDepthUsdE6 = [uint128(0), 0, 0, 0, 0, 0];
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        src.post(M, r, v, rs, ss);
    }

    /// F-01: an all-zero depth report must not let anyone liquidate a healthy loan in one call.
    function test_F01_zeroDepthReportCannotLiquidate() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postZeroDepthAt(t, 38e8);
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.NoDepth.selector);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
        require(market.debtOf(BORROWER) == 30_000e6, "debt must be untouched");
    }

    /// F-01 control: with normal depth an underwater-enough loan is still liquidated one chunk at a time.
    function test_F01_control_normalDepthStillOneChunk() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        uint256 t = block.timestamp + 60; vm.warp(t); _postAt(t, 3155e6);                  // liquidatable, above 100% + bonus (B-09)
        (,, uint256 chunk) = engine.caps(M);
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        vm.startPrank(LIQUIDATOR); market.liquidate(BORROWER, type(uint256).max); vm.stopPrank();
        require(before - usdc.balanceOf(LIQUIDATOR) == chunk * 10_000 / 10_500, "must repay one chunk net of the bonus (V12)");
        require(market.debtOf(BORROWER) > 0, "one call must not repay the whole debt");
    }

    /// F-02: healthBps() must include interest accrued since the last interaction.
    function test_F02_healthViewIncludesPendingInterest() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        uint256 h0 = market.healthBps(BORROWER);
        uint256 t = block.timestamp + 365 days; vm.warp(t); _postAt(t, 38e8);
        require(market.currentDebt(BORROWER) > 30_000e6, "pending interest must show");
        require(market.healthBps(BORROWER) < h0, "health must fall as interest accrues");
    }

    /* ---------- market v4: bug-bounty fixes B-01..B-04 (reports of 1-2 Dec 2026) ---------- */
    function _smallMarket() internal returns (IsobathMarket m) {
        m = new IsobathMarket(IERC20(address(whype)), IERC20(address(usdc)), engine, M, address(this), 10_000e6, 15_000e6);
        m.setGuard(true, 10_000e6, 15_000e6);
        usdc.mint(LENDER, 200e6);
        vm.startPrank(LENDER); usdc.approve(address(m), type(uint256).max); m.supply(200e6); vm.stopPrank();
        vm.startPrank(BORROWER); whype.approve(address(m), type(uint256).max); usdc.approve(address(m), type(uint256).max); vm.stopPrank();
    }

    /// B-01: on a small market, total debt keeps the interest even when something accrues every few seconds.
    function test_B01_totalDebtKeepsInterestUnderFrequentAccrual() public {
        IsobathMarket m = _smallMarket();
        usdc.mint(BORROWER, 1e6);
        vm.startPrank(BORROWER); m.deposit(5e18); m.borrow(100e6); vm.stopPrank();
        uint256 t = block.timestamp;
        // every 4 s for one hour the borrower repays 2 raw units, forcing an accrual each time. At 7% a year each
        // 4-second step adds about 0.09 raw units, which v3 rounded to zero on totalDebt. One hour is ~799 raw units.
        // (2, not 1: since v9 a repay that removes no scaled debt reverts. Each repay of 2 removes about 1.)
        vm.startPrank(BORROWER);
        for (uint256 i; i < 900; i++) { t += 4; vm.warp(t); m.repay(2); }
        vm.stopPrank();
        uint256 owed = m.debtOf(BORROWER);
        uint256 td = m.totalDebt();
        require(owed + 900 > 100e6 + 700, "borrower must owe about an hour of interest");
        require(td + 2 >= owed && td <= owed, "total debt must match what the borrower owes");
        require(m.totalAssets() > 200e6, "lenders must see the interest as it accrues");
    }

    /// B-02: zero amounts are rejected everywhere.
    function test_B02_zeroAmountsRevert() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Zero.selector); market.repay(0);
        vm.expectRevert(IsobathMarket.Zero.selector); market.withdraw(0);
        vm.expectRevert(IsobathMarket.Zero.selector); market.liquidate(BORROWER, 0);
        vm.stopPrank();
        vm.startPrank(BORROWER);
        vm.expectRevert(IsobathMarket.Zero.selector); market.borrow(0);
        vm.expectRevert(IsobathMarket.Zero.selector); market.withdrawCollateral(0);
        vm.stopPrank();
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Zero.selector); market.repay(1);   // no debt: nothing to repay
        vm.stopPrank();
    }

    /// B-03: USDC sent straight to the market changes neither the rate nor what lenders own.
    function test_B03_directTransferDoesNotMoveRate() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        uint256 r0 = market.borrowRatePerYearE18(); uint256 ta0 = market.totalAssets();
        vm.startPrank(LIQUIDATOR); usdc.transfer(address(market), 500_000e6); vm.stopPrank();
        require(market.borrowRatePerYearE18() == r0, "a donation must not change the rate");
        require(market.totalAssets() == ta0, "a donation must not change lender assets");
    }

    /// B-04: when idle collateral fills the cap, a borrower can still top up; a new depositor cannot.
    /// B-04 / B-08: the collateral caps bind every deposit. A borrower facing a full cap protects the loan with repay().
    function test_B04_capBindsEveryoneButRepayStaysOpen() public {
        address b2 = address(0x1004); market.setAllowed(b2, true); whype.mint(b2, 1_000e18);
        vm.startPrank(b2); whype.approve(address(market), type(uint256).max); vm.stopPrank();
        vm.startPrank(BORROWER); market.deposit(500e18); market.borrow(10_000e6); vm.stopPrank();
        market.setGuard(false, 2_000_000e6, 20_000e6);                 // $20K cap; $19K already used
        vm.startPrank(b2); market.deposit(26e18); vm.stopPrank();      // idle collateral fills the cap
        vm.startPrank(BORROWER);
        vm.expectRevert(IsobathMarket.CapExceeded.selector);
        market.deposit(100e18);                                        // no exemption, even with debt
        market.repay(5_000e6);                                         // repay is always open
        vm.stopPrank();
        require(market.debtOf(BORROWER) <= 5_000e6 + 1, "repay must go through");
    }

    /// B-05: a solvent position whose equity is below the 5% bonus is closed in full with no bad debt, so neither a
    /// liquidator nor the borrower (self-liquidating) can make lenders absorb a write-off.
    function test_B05_solventLiquidationWritesNoBadDebt() public {
        vm.startPrank(BORROWER); market.deposit(5e18); market.borrow(148e6); vm.stopPrank();   // $190 collateral
        _repost(31e8);                                                                          // $155: solvent, liquidatable
        require(market.healthBps(BORROWER) < 10_000, "should be liquidatable");
        uint256 debt = market.currentDebt(BORROWER);
        require(market.valueUsd(5e18) >= debt, "setup: position must still be solvent");
        uint256 cash0 = market.cash();
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.RepayFull.selector);
        market.liquidate(BORROWER, debt - 1);                    // short of the full debt: cannot take all the collateral
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
        uint256 paid = before - usdc.balanceOf(LIQUIDATOR);
        require(paid >= debt, "liquidator must repay the whole debt");
        require(market.debtOf(BORROWER) == 0 && market.collateralOf(BORROWER) == 0, "position must be closed");
        require(market.cash() == cash0 + paid, "all repaid USDC must reach lenders");
        require(market.totalDebt() <= 2, "no debt may be written off");
    }

    /// B-06 (bounty): a solvent position cannot be pushed underwater by a partial liquidation sized to leave dust
    /// collateral, so the two-step bypass of B-05 (dust, then write-off) is closed.
    function test_B06_sizedPartialLiquidationCannotForceBadDebt() public {
        vm.startPrank(BORROWER); market.deposit(5e18); market.borrow(148e6); vm.stopPrank();   // $190 collateral
        _repost(31e8);
        _repost(298e7);                                                                         // $149: solvent, liquidatable
        uint256 debt = market.currentDebt(BORROWER);
        require(market.valueUsd(5e18) >= debt, "setup: position must still be solvent");
        require(market.healthBps(BORROWER) < 10_000, "setup: should be liquidatable");
        uint256 px = market.price();
        (uint16 bonus,,,,,,,,) = engine.params(M);
        uint256 r = 5e18 * px * 10_000 / ((10_000 + uint256(bonus)) * 1e2 * 1e18) - 1;       // sized to leave dust
        require(r < debt, "setup: sized repay below the debt");
        uint256 cash0 = market.cash();
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.RepayFull.selector);
        market.liquidate(BORROWER, r);                           // step 1 of the bypass is refused
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
        uint256 paid = before - usdc.balanceOf(LIQUIDATOR);
        require(paid >= debt, "liquidator must repay the whole debt");
        require(market.debtOf(BORROWER) == 0, "position must be closed");
        require(market.cash() == cash0 + paid, "all repaid USDC must reach lenders");
        require(market.totalDebt() <= 2, "no debt may be written off");
    }

    /// B-07 (bounty): a dust loan no longer lets a borrower deposit past the collateral caps.
    function test_B07_dustLoanCannotBypassCollateralCap() public {
        market.setGuard(false, 2_000_000e6, 20_000e6);                 // $20K collateral cap
        vm.startPrank(BORROWER);
        market.deposit(1e18);
        market.borrow(1);                                              // 1 micro-USDC of debt
        vm.expectRevert(IsobathMarket.CapExceeded.selector);
        market.deposit(5_000e18);                                      // $190K: far past the cap
        vm.stopPrank();
        require(market.collateralOf(BORROWER) == 1e18, "the oversized deposit must not go through");
    }

    /// B-08 (bounty): borrowing cannot unlock deposits past the cap, so the loop and the repay-after trick are closed.
    function test_B08_borrowThenTopUpCannotPassCap() public {
        market.setGuard(false, 2_000_000e6, 15_000e6);
        vm.startPrank(BORROWER);
        market.deposit(200e18);                                        // $7,600
        market.borrow(5_000e6);
        vm.expectRevert(IsobathMarket.CapExceeded.selector);
        market.deposit(200e18);                                        // would reach $15,200
        vm.stopPrank();
        require(market.valueUsd(market.totalCollateral()) <= market.collateralCapUsd(), "cap must hold");
    }

    /// B-09 (bounty): a partial liquidation sized to land on the boundary (with the debt rounding) cannot leave a
    /// solvent position below 100% + bonus, so no second call can write debt off.
    function test_B09_boundaryLiquidationCannotForceBadDebt() public {
        vm.startPrank(BORROWER); market.deposit(5e18); market.borrow(148e6); vm.stopPrank();   // $190 collateral
        _repost(31e8);
        _repost(298e7);                                                                         // $149: solvent, liquidatable
        uint256 debt = market.currentDebt(BORROWER);
        require(market.valueUsd(5e18) >= debt, "setup: solvent");
        require(market.healthBps(BORROWER) < 10_000, "setup: liquidatable");
        uint256 cash0 = market.cash();
        vm.startPrank(LIQUIDATOR);
        // every partial size that leaves real debt behind is refused
        uint256[4] memory tries = [uint256(10e6), 40e6, 60e6, 100e6];
        for (uint256 i; i < 4; i++) {
            vm.expectRevert(IsobathMarket.RepayFull.selector);
            market.liquidate(BORROWER, tries[i]);
        }
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
        uint256 paid = before - usdc.balanceOf(LIQUIDATOR);
        require(paid >= debt, "liquidator must repay the whole debt");
        require(market.debtOf(BORROWER) == 0, "position must be closed");
        require(market.cash() == cash0 + paid, "all repaid USDC must reach lenders");
        require(market.totalDebt() <= 2, "no debt may be written off");
    }

    /* ---------- market v9: bug-bounty fix B-10 and hardening (reports of 2 Dec 2026) ---------- */
    /// B-10 (bounty): an underwater position cannot be partially liquidated to leave dust collateral. That would delay
    /// the write-off and let a lender (the liquidator) withdraw in full while the other lenders absorb the whole loss.
    function test_B10_underwaterPartialCannotDelayWriteOff() public {
        address lender2 = address(0x1005); market.setAllowed(lender2, true);
        usdc.mint(lender2, 100_000e6);
        vm.startPrank(lender2); usdc.approve(address(market), type(uint256).max); market.supply(100_000e6); vm.stopPrank();
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        _repost(31e8); _repost(25e8); _repost(20e8); _repost(16e8);   // $16K of collateral against $30K of debt
        uint256 debt = market.currentDebt(BORROWER);
        require(market.valueUsd(1000e18) < debt, "setup: underwater");
        uint256 px = market.price();
        (uint16 bonus,,,,,,,,) = engine.params(M);
        // V10: the bonus tapers with the shortfall (deep underwater, close to the full 5%)
        uint256 v = 1000e18 * px / 1e2 / 1e18;
        uint256 fb = v - v * 10_000 / (10_000 + uint256(bonus));
        uint256 full = v - fb * (debt - v) / ((debt - v) + fb);
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.RepayFull.selector);
        market.liquidate(BORROWER, full - 1);                          // sized to leave dust collateral: refused
        vm.expectRevert(IsobathMarket.RepayFull.selector);
        market.liquidate(BORROWER, 1_000e6);                           // any partial is refused
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
        require(before - usdc.balanceOf(LIQUIDATOR) == full, "liquidator pays the collateral value less the tapered bonus");
        require(market.collateralOf(BORROWER) == 0 && market.debtOf(BORROWER) == 0, "closed in one call");
        require(market.totalDebt() <= 10, "bad debt must be written off in the same call");
        require(market.totalAssets() <= market.cash() + 10, "no lender may exit at a share price that still counts the bad debt");
        // the loss is shared pro rata: lender2 can only take its share of the reduced assets
        uint256 sh = market.shares(lender2);
        uint256 owed = sh * (market.totalAssets() + 1) / (market.totalShares() + 1e6);
        require(owed < 100_000e6, "lender2 must share the loss");
    }

    /// V9: a repay too small to remove any scaled debt reverts instead of being taken for nothing.
    function test_V9_repayThatCutsNothingReverts() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        uint256 t = block.timestamp + 30 days; vm.warp(t); _postAt(t, 38e8);
        vm.startPrank(BORROWER);
        vm.expectRevert(IsobathMarket.Zero.selector);
        market.repay(1);                                               // index > 1: 1 raw unit cuts 0 scaled debt
        uint256 d0 = market.currentDebt(BORROWER);
        market.repay(1_000e6);
        vm.stopPrank();
        require(market.debtOf(BORROWER) < d0, "a normal repay still works");
    }

    /// V9: a partial liquidation of a solvent position too small to remove any scaled debt cannot take collateral.
    function test_V9_dustLiquidationTakesNothing() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        uint256 t = block.timestamp + 1 days; vm.warp(t); _postAt(t, 38e8);   // index > 1: 1 raw unit cuts 0 scaled debt
        _repost(3155e6);                                               // liquidatable, still above 100% + bonus
        require(market.healthBps(BORROWER) < 10_000, "setup: liquidatable");
        uint256 c0 = market.collateralOf(BORROWER);
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Zero.selector);
        market.liquidate(BORROWER, 1);
        vm.stopPrank();
        require(market.collateralOf(BORROWER) == c0, "no collateral may leave");
    }

    /* ---------- market v10: bug-bounty reports of 3 Dec 2026 ---------- */
    function _postBandsAt(uint256 t, uint256 priceE8, uint128[6] memory bands) internal {
        DepthReport memory r = _report(priceE8);
        r.timestamp = uint64(t); r.hcTime = uint64(t * 1000); r.bidDepthUsdE6 = bands;
        (uint8 v, bytes32 rs, bytes32 ss) = vm.sign(KEEPER_PK, src.digest(M, r));
        src.post(M, r, v, rs, ss);
    }

    /// V10 (bonus cliff): a barely-underwater position no longer writes off the full 5% bonus. The write-off is the
    /// shortfall plus a bonus that tapers to zero with it, so it stays below twice the real shortfall.
    function test_V10_barelyUnderwaterWritesOffLittleMoreThanTheShortfall() public {
        vm.startPrank(BORROWER); market.deposit(5e18); market.borrow(148e6); vm.stopPrank();   // $190 at $38
        _repost(31e8); _repost(2950e6);                                   // $147.50 of collateral against ~$148 of debt
        uint256 debt = market.currentDebt(BORROWER);
        uint256 v = market.valueUsd(5e18);
        require(v < debt && debt - v < 1e6, "setup: underwater by less than $1");
        require(market.healthBps(BORROWER) < 10_000, "setup: liquidatable");
        uint256 before = usdc.balanceOf(LIQUIDATOR);
        vm.startPrank(LIQUIDATOR); market.liquidate(BORROWER, type(uint256).max); vm.stopPrank();
        uint256 paid = before - usdc.balanceOf(LIQUIDATOR);
        require(market.collateralOf(BORROWER) == 0 && market.debtOf(BORROWER) == 0, "closed in one call");
        uint256 writtenOff = debt - paid;
        require(writtenOff < 2 * (debt - v) + 2, "write-off must stay close to the real shortfall (v9: the full ~$7 bonus)");
        require(paid <= v, "the liquidator never pays more than the collateral is worth");
    }

    /// V10: borrow() checks the rounded-up debt it records, so a dust loan cannot open below 100% (Conan).
    function test_V10_dustBorrowCannotOpenBelowThreshold() public {
        _repost(38e8);                                                   // time passes: debtIndex > 1e18
        uint256 coll = 78_536_544_841;                                   // worth 2 micro-USDC at $38
        whype.mint(BORROWER, coll);
        vm.startPrank(BORROWER);
        market.deposit(coll);
        require(market.valueUsd(coll) == 2, "setup: 2 micro-USDC of collateral");
        vm.expectRevert(IsobathMarket.AboveLtv.selector);
        market.borrow(1);                                                // would be recorded as 2 (100%): refused
        vm.stopPrank();
    }

    /// V10: a position pushed above maxSizeChunks (LTV 0) can still shrink while it stays 20% above its threshold.
    function test_V10_oversizedPositionCanShrinkSafely() public {
        vm.startPrank(BORROWER); market.deposit(1900e18); market.borrow(10_000e6); vm.stopPrank();   // $72,200, 16 chunks
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postBandsAt(t, 38e8, [uint128(20_000e6), 50_000e6, 100_000e6, 200_000e6, 400_000e6, 800_000e6]);  // book 10x thinner
        IsobathRiskEngine.Quote memory q = engine.quote(M, market.valueUsd(1900e18));
        require(q.n > 64 && q.ltvBps == 0, "setup: above maxSizeChunks, LTV 0");
        require(market.healthBps(BORROWER) > 12_000, "setup: far from liquidation");
        vm.startPrank(BORROWER);
        market.withdrawCollateral(100e18);                               // v9: AboveLtv for any amount
        vm.expectRevert(IsobathMarket.AboveLtv.selector);
        market.withdrawCollateral(1790e18);                              // leaving $380 against $10K of debt: refused
        vm.stopPrank();
        require(market.collateralOf(BORROWER) == 1800e18, "only the safe withdrawal went through");
    }

    /* ---------- risk engine v3: bug-bounty reports of 3 Dec 2026 ---------- */
    /// V3 (Kirito): a thin book cannot push LT to 0 and liquidate a heavily overcollateralised loan; the floor never
    /// lets the position borrow more.
    function test_V3_ltFloorProtectsOvercollateralisedLoan() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();   // $38,000 vs $10,000
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postBandsAt(t, 38e8, [uint128(100e6), 200e6, 300e6, 400e6, 500e6, 600e6]);                 // dust-thin book
        IsobathRiskEngine.Quote memory q = engine.quote(M, market.valueUsd(1000e18));
        require(q.ltvBps == 0, "a thin book must not allow new borrowing");
        require(q.ltBps == engine.LT_FLOOR_BPS(), "LT must stop at the floor");
        require(market.healthBps(BORROWER) >= 10_000, "a 3.8x collateralised loan must stay healthy");
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Healthy.selector);
        market.liquidate(BORROWER, type(uint256).max);
        vm.stopPrank();
    }

    /// V3: below the floor, a loan is still liquidatable (the floor is a floor, not an exemption).
    function test_V3_belowFloorStillLiquidatable() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(20_000e6); vm.stopPrank();   // $38,000 vs $20,000
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postBandsAt(t, 38e8, [uint128(100e6), 200e6, 300e6, 400e6, 500e6, 600e6]);
        require(market.healthBps(BORROWER) < 10_000, "1.9x collateral is under a 50% threshold");
    }

    /// V3 (ronaldddfrm): impact rounds up instead of down, so rounding can only understate LTV.
    function test_V3_impactRoundsUp() public view {
        DepthReport memory r = _report(38e8);
        require(engine.impactBps(r, 10_000e6) == 1, "0.25 bp of impact must round up to 1, not down to 0");
    }

    /// V3: governance cannot set an unbounded liquidation bonus.
    function test_V3_setParamsBoundsBonus() public {
        try engine.setParams(M, IsobathRiskEngine.Params({ bonusBps: 1001, horizonMin: 30, zE2: 233, kappaBps: 10,
            refillsPerHour: 4, unwindHours: 4, maxLtvBps: 8000, permanentBps: 5000, maxSizeChunks: 64 })) {
            revert("a bonus above 10% must be refused");
        } catch {}
    }

    /* ---------- risk engine v4 / market v12: reports of 3 Dec 2026 after v3 ---------- */
    /// V4/V12 (Saroka): a position with no real unwind capacity cannot withdraw collateral on the strength of the floor.
    function test_V12_oversizedWithdrawUsesUnflooredLt() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postBandsAt(t, 38e8, [uint128(100e6), 200e6, 300e6, 400e6, 500e6, 600e6]);                 // dust-thin book
        IsobathRiskEngine.Quote memory q = engine.quote(M, market.valueUsd(900e18));
        require(q.rawLtBps == 0 && q.ltBps == engine.LT_FLOOR_BPS(), "setup: real LT 0, floored 50%");
        vm.startPrank(BORROWER);
        vm.expectRevert(IsobathMarket.AboveLtv.selector);
        market.withdrawCollateral(100e18);                               // v11 allowed this on the floored LT
        vm.stopPrank();
    }

    /// V4 (cmiiw) + V5: a whole book smaller than the position is seen. V5 prices only the unfillable $2.5K at 100%:
    /// ($10K x 100 bps + $2.5K x 10,000 bps) / $12.5K = 2,080 bps, instead of reading the whole sale as 100%.
    function test_V5_exhaustedBookPricesOnlyTheRemainder() public {
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postBandsAt(t, 38e8, [uint128(500e6), 1_000e6, 2_000e6, 4_000e6, 10_000e6, 10_000e6]);       // $10K within 500 bps
        IsobathRiskEngine.Quote memory q = engine.quote(M, 12_500e6);
        require(q.impactBps == 2_080, "the remainder beyond the book is priced at 100%, the rest at the book's impact");
        require(q.rawLtBps == 10_000 - 500 - 2_080, "real threshold follows");
    }

    /* ---------- risk engine v5 / market v13: reports of 3-4 Dec 2026 ---------- */
    function _useLiveKappa() internal {
        engine.setParams(M, IsobathRiskEngine.Params({ bonusBps: 500, horizonMin: 30, zE2: 233, kappaBps: 2500,
            refillsPerHour: 4, unwindHours: 4, maxLtvBps: 8000, permanentBps: 5000, maxSizeChunks: 64 }));
    }

    /// V5 (Revly Rotty): 1 micro-USDC less depth at the edge of the book moves the threshold by a basis point at most,
    /// instead of dropping it from ~92.5% to 0 (and then to the 50% floor).
    function test_V5_thresholdContinuousAtBookEdge() public {
        _useLiveKappa();
        // fixed times (setUp starts at 1_000_000): with via_ir a `block.timestamp + 60` kept in a local can be re-read after vm.warp
        vm.warp(1_000_060);
        _postBandsAt(1_000_060, 38e8, [uint128(500e6), 1_000e6, 2_000e6, 4_000e6, 10_000e6, 12_500e6]);      // exactly $12.5K
        IsobathRiskEngine.Quote memory a = engine.quote(M, 12_500e6);
        vm.warp(1_000_120);
        _postBandsAt(1_000_120, 38e8, [uint128(500e6), 1_000e6, 2_000e6, 4_000e6, 10_000e6, 12_500e6 - 1]);  // 1 micro-USDC less
        IsobathRiskEngine.Quote memory b = engine.quote(M, 12_500e6);
        require(a.rawLtBps > 9_000, "setup: the whole book fills the position");
        require(a.rawLtBps <= b.rawLtBps + 1, "no cliff: the threshold moves by at most 1 bp");
        require(b.ltvBps + 1 >= a.ltvBps, "and so does the borrow limit");
    }

    /// V5 (RoadtoRich): with no reported depth the threshold keeps the 50% floor (LTV stays 0), and a solvent loan
    /// still cannot be liquidated (NoDepth).
    function test_V5_zeroDepthKeepsTheFloor() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();   // $38,000 vs $10,000
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postZeroDepthAt(t, 38e8);
        IsobathRiskEngine.Quote memory q = engine.quote(M, 38_000e6);
        require(q.chunkUsd == 0 && q.ltvBps == 0, "no depth: no borrowing");
        require(q.ltBps == engine.LT_FLOOR_BPS() && q.rawLtBps == 0, "floored threshold, real one 0");
        require(market.healthBps(BORROWER) >= 10_000, "a 26% LTV loan reads healthy under the floor");
    }

    /// V5 (azhari / thisALL): a position that slightly exceeds the whole book keeps a real borrow limit, so a healthy
    /// low-LTV borrower can still withdraw some collateral instead of being frozen.
    function test_V5_slightlyOversizedPositionCanStillWithdraw() public {
        _useLiveKappa();
        vm.startPrank(BORROWER); market.deposit(400e18); market.borrow(3_000e6); vm.stopPrank();     // $15,200 vs $3,000
        uint256 t = block.timestamp + 60; vm.warp(t);
        _postBandsAt(t, 38e8, [uint128(2_000e6), 5_000e6, 7_000e6, 9_000e6, 10_000e6, 12_000e6]);    // book $12K < $15.2K
        IsobathRiskEngine.Quote memory q = engine.quote(M, market.valueUsd(390e18));
        require(q.rawLtBps > 0 && q.ltvBps > 0, "v5: a real threshold and borrow limit remain");
        vm.startPrank(BORROWER); market.withdrawCollateral(10e18); vm.stopPrank();                   // v12: AboveLtv
        require(market.collateralOf(BORROWER) == 390e18, "the withdrawal went through");
    }

    /// V13 (Freeday): anyone can repay a borrower's debt with their own USDC; the payer pays, the borrower owes less.
    function test_V13_repayForOnBehalf() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        uint256 helperBefore = usdc.balanceOf(LIQUIDATOR);
        vm.startPrank(LIQUIDATOR);
        market.repayFor(BORROWER, 4_000e6);
        require(market.debtOf(BORROWER) == 6_000e6, "the borrower owes 4,000 less");
        require(helperBefore - usdc.balanceOf(LIQUIDATOR) == 4_000e6, "the helper paid it");
        market.repayFor(BORROWER, type(uint256).max);                   // capped at the debt
        vm.stopPrank();
        require(market.debtOf(BORROWER) == 0, "fully repaid on behalf");
        vm.startPrank(BORROWER); market.withdrawCollateral(1000e18); vm.stopPrank();
        require(whype.balanceOf(BORROWER) == 10_000e18, "the borrower takes the collateral back");
        vm.startPrank(LIQUIDATOR);
        vm.expectRevert(IsobathMarket.Zero.selector);
        market.repayFor(address(0), 1e6);
        vm.stopPrank();
    }

    /// V12 (dandysuper): a partial liquidation sells at most one chunk of collateral, bonus included.
    function test_V12_partialSellsWithinChunk() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(30_000e6); vm.stopPrank();
        vm.warp(block.timestamp + 60); _post(3155e6);
        (,, uint256 chunk) = engine.caps(M);
        vm.startPrank(LIQUIDATOR); market.liquidate(BORROWER, type(uint256).max); vm.stopPrank();
        require(market.valueUsd(whype.balanceOf(LIQUIDATOR)) <= chunk, "seized value must fit the chunk");
    }

    /// V12 (cmiiw): the *Current views include pending interest; the stored totals still read the last accrual.
    function test_V12_currentViewsIncludePendingInterest() public {
        vm.startPrank(BORROWER); market.deposit(1000e18); market.borrow(10_000e6); vm.stopPrank();
        vm.warp(block.timestamp + 30 days);
        require(market.totalDebtCurrent() > market.totalDebt(), "pending interest must show in the current view");
        require(market.totalAssetsCurrent() > market.totalAssets(), "and in current total assets");
    }
}
