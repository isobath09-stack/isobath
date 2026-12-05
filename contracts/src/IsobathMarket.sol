// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IsobathRiskEngine} from "./IsobathRiskEngine.sol";
import {DepthReport} from "./IDepthSource.sol";

interface IERC20 {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function decimals() external view returns (uint8);
}

/// @title IsobathMarket — isolated collateral/USDC lending market with depth-aware limits
/// @notice Borrow limits use the size-aware LTV from IsobathRiskEngine; deposits and borrows respect depth-derived caps;
///         liquidations are capped at one depth-sized chunk per call so each sale fits what the book can absorb
///         (an underwater position is the exception: it is closed in one call, see B-10).
///         GUARDED BETA: supply, deposit and borrow are limited to allow-listed wallets (until `open` is set) and to
///         hard owner-set caps on total supply and total collateral value. Repay, withdraw and liquidate stay open to
///         everyone, so funds can always leave. STATUS: compiled and tested (contracts/test); internal security review
///         fixes applied (see SECURITY-REVIEW.md); not externally audited.
///         V4 (bug-bounty fixes B-01..B-04): debt is stored in index-scaled units so total debt has the same precision
///         as each borrower's debt; zero amounts are rejected; USDC held by the market is tracked internally so a direct
///         transfer cannot move the interest rate. (B-04's top-up exemption was removed in v8: the collateral caps bind
///         every deposit, and a borrower close to liquidation protects the loan with repay(), which is always open.)
///         V9 (bug-bounty fix B-10): a liquidation of an underwater position seizes all of its collateral, so the bad
///         debt is written off in the same call and no lender can exit at an inflated share price before it lands.
///         Also: a zero oracle price is refused, and a repay or partial liquidation too small to reduce the debt reverts.
///         V10 (bug-bounty reports of 3 Dec 2026): the underwater liquidation bonus tapers to zero as the shortfall shrinks,
///         so a barely-underwater position no longer writes off the full 5% bonus (bonus cliff at value == debt); the
///         solvent/underwater split uses an exact comparison (no floor/ceil window); NoDepth applies only to the solvent
///         branch, so an empty depth report cannot block the write-off of an underwater position; borrow() checks the
///         rounded-up debt it will really record; and a position above maxSizeChunks may withdraw collateral while it
///         stays at least 20% above its liquidation threshold.
/// V12 (bug-bounty reports of 3 Dec 2026, on risk engine v4): the oversized-withdrawal check uses the unfloored LT;
/// a partial liquidation repays at most chunk / (1 + bonus) so the seized collateral (bonus included) fits the chunk;
/// a solvent partial that would seize nothing is refused; zero-value token transfers are skipped; the global borrow cap
/// uses the rounded-up recorded debt; views totalDebtCurrent/totalAssetsCurrent include pending interest.
/// V13 (bug-bounty report of 3 Dec 2026, Freeday): repayFor() lets anyone repay a borrower's debt from their own USDC,
/// so a helper can rescue a position whose owner is offline. Runs on risk engine v5 (continuous full-size impact,
/// floored threshold with no depth).
contract IsobathMarket {
    IERC20 public immutable collateral;
    IERC20 public immutable usdc;
    IsobathRiskEngine public immutable engine;
    bytes32 public immutable marketId;
    uint256 private immutable collScale;   // 10**collateral decimals

    // lenders (share accounting) and borrowers
    uint256 public totalShares; uint256 public lastAccrual; uint256 public totalCollateral;
    mapping(address => uint256) public shares;
    mapping(address => uint256) public collateralOf;
    // B-01: debt is stored as scaled units; debt = scaled * debtIndex / 1e18 (rounded up for the borrower).
    // totalScaledDebt is the exact sum of every scaledDebtOf, so total debt never drifts from what borrowers owe.
    mapping(address => uint256) public scaledDebtOf;
    uint256 public totalScaledDebt;
    uint256 public debtIndex = 1e18;
    // B-03: USDC the market holds for lenders, counted internally. Tokens sent straight to the contract are ignored.
    uint256 public cash;
    uint256 private _lock = 1;
    // R-02: virtual shares/assets make a first-depositor donation attack cost far more than it can steal
    uint256 private constant VIRTUAL_SHARES = 1e6;
    uint256 private constant VIRTUAL_ASSETS = 1;

    // guarded beta
    address public owner;
    bool public open;                                   // false: only allow-listed wallets may supply/deposit/borrow
    mapping(address => bool) public allowed;
    uint256 public supplyCap;                           // max total USDC assets in the market (6 decimals)
    uint256 public collateralCapUsd;                    // max total collateral value (USDC 6 decimals), on top of the depth cap

    event Supplied(address indexed who, uint256 assets, uint256 shares);
    event Withdrawn(address indexed who, uint256 assets, uint256 shares);
    event Deposited(address indexed who, uint256 amount);
    event CollateralWithdrawn(address indexed who, uint256 amount);
    event Borrowed(address indexed who, uint256 amount, uint256 ltvBps);
    event Repaid(address indexed who, uint256 amount);
    event Liquidated(address indexed who, address indexed by, uint256 repaid, uint256 seized);
    event BadDebt(address indexed who, uint256 amount);

    event AllowedSet(address indexed who, bool ok); event GuardSet(bool open, uint256 supplyCap, uint256 collateralCapUsd); event OwnerSet(address indexed owner);
    error NotOwner(); error NotAllowed();
    error Reentrant(); error RepayFull(); error Zero(); error CapExceeded(); error AboveLtv(); error Healthy(); error Liquidity(); error TransferFailed(); error NoDepth(); error NoPrice();

    constructor(IERC20 collateral_, IERC20 usdc_, IsobathRiskEngine engine_, bytes32 marketId_, address owner_, uint256 supplyCap_, uint256 collateralCapUsd_) {
        collateral = collateral_; usdc = usdc_; engine = engine_; marketId = marketId_;
        collScale = 10 ** uint256(collateral_.decimals()); lastAccrual = block.timestamp;
        owner = owner_; allowed[owner_] = true; supplyCap = supplyCap_; collateralCapUsd = collateralCapUsd_;
        emit OwnerSet(owner_); emit AllowedSet(owner_, true); emit GuardSet(false, supplyCap_, collateralCapUsd_);
    }
    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    modifier onlyAllowed() { if (!open && !allowed[msg.sender]) revert NotAllowed(); _; }
    function setAllowed(address who, bool ok) external onlyOwner { allowed[who] = ok; emit AllowedSet(who, ok); }
    function setGuard(bool open_, uint256 supplyCap_, uint256 collateralCapUsd_) external onlyOwner { open = open_; supplyCap = supplyCap_; collateralCapUsd = collateralCapUsd_; emit GuardSet(open_, supplyCap_, collateralCapUsd_); }
    function setOwner(address o) external onlyOwner { if (o == address(0)) revert Zero(); owner = o; emit OwnerSet(o); }
    modifier nonReentrant() { if (_lock != 1) revert Reentrant(); _lock = 2; _; _lock = 1; }

    /* ---------- pricing ---------- */
    /// V9: a zero price would make every position look worthless (and divide by zero in liquidate), so it is refused.
    function price() public view returns (uint256 priceE8) { priceE8 = engine.report(marketId).priceE8; if (priceE8 == 0) revert NoPrice(); }
    function valueUsd(uint256 collAmount) public view returns (uint256) { return collAmount * price() / 1e2 / collScale; } // USDC e6

    /* ---------- interest (kinked utilisation curve; the index compounds at every accrual, as in Compound/Aave) ---------- */
    function totalAssets() public view returns (uint256) { return cash + totalDebt(); }
    /// Total debt at the last accrual (same rounding as the sum of borrowers' debts).
    function totalDebt() public view returns (uint256) { return totalScaledDebt * debtIndex / 1e18; }
    /// V12 (bounty, views only): totals including interest accrued since the last state-changing call.
    function totalDebtCurrent() public view returns (uint256) { return totalScaledDebt * _pendingIndex() / 1e18; }
    function totalAssetsCurrent() public view returns (uint256) { return cash + totalDebtCurrent(); }
    function borrowRatePerYearE18() public view returns (uint256) {
        uint256 td = totalDebt(); uint256 ta = cash + td; uint256 u = ta == 0 ? 0 : td * 1e18 / ta;
        uint256 kink = 0.8e18;
        return u <= kink ? 0.02e18 + 0.08e18 * u / kink : 0.10e18 + 1.5e18 * (u - kink) / (1e18 - kink);
    }
    /// B-01: only the index grows. Total debt is derived from it, so there is no separate rounding to lose.
    function _accrue() internal {
        uint256 dt = block.timestamp - lastAccrual; if (dt == 0) return;
        uint256 growth = borrowRatePerYearE18() * dt / 365 days;
        debtIndex += debtIndex * growth / 1e18; lastAccrual = block.timestamp;
    }
    function _pendingIndex() internal view returns (uint256) {
        return debtIndex + debtIndex * (borrowRatePerYearE18() * (block.timestamp - lastAccrual) / 365 days) / 1e18;
    }
    function _toDebt(uint256 scaled, uint256 idx) internal pure returns (uint256) { return (scaled * idx + 1e18 - 1) / 1e18; }
    /// Debt at the last accrual. Same name and selector as v3 so existing readers keep working.
    function debtOf(address who) public view returns (uint256) { return _toDebt(scaledDebtOf[who], debtIndex); }
    /// F-02 (bounty): debt including interest accrued since the last state-changing call, for views.
    function currentDebt(address who) public view returns (uint256) { return _toDebt(scaledDebtOf[who], _pendingIndex()); }
    /// Takes `x` off `who`'s debt (x <= debt). A full repayment clears the scaled balance exactly. Returns the scaled cut.
    function _reduceDebtOf(address who, uint256 x) internal returns (uint256 cut) {
        uint256 sc = scaledDebtOf[who];
        uint256 d = _toDebt(sc, debtIndex);
        cut = x >= d ? sc : x * 1e18 / debtIndex;
        if (cut > sc) cut = sc;
        scaledDebtOf[who] = sc - cut; totalScaledDebt -= cut;
    }

    /* ---------- lenders ---------- */
    function supply(uint256 assets) external nonReentrant onlyAllowed {
        if (assets == 0) revert Zero(); _accrue();
        uint256 ta = totalAssets();
        if (ta + assets > supplyCap) revert CapExceeded();
        uint256 sh = assets * (totalShares + VIRTUAL_SHARES) / (ta + VIRTUAL_ASSETS);
        if (sh == 0) revert Zero();
        shares[msg.sender] += sh; totalShares += sh; cash += assets; emit Supplied(msg.sender, assets, sh); _in(usdc, assets);
    }
    function withdraw(uint256 sh) external nonReentrant {
        if (sh == 0) revert Zero();                                                     // B-02
        _accrue(); uint256 assets = sh * (totalAssets() + VIRTUAL_ASSETS) / (totalShares + VIRTUAL_SHARES);
        if (assets == 0) revert Zero();
        if (assets > cash) revert Liquidity();
        shares[msg.sender] -= sh; totalShares -= sh; cash -= assets; emit Withdrawn(msg.sender, assets, sh); _out(usdc, msg.sender, assets);
    }

    /* ---------- borrowers ---------- */
    function deposit(uint256 amount) external nonReentrant onlyAllowed {
        if (amount == 0) revert Zero();
        // B-07 / B-08 (bounty): the collateral caps apply to every deposit, with no exemption. The earlier top-up exemption
        // (B-04) could be looped with borrows and survived repayment. A borrower close to liquidation protects the loan
        // with repay(), which is always open; the owner can raise the caps if idle collateral ever fills them.
        (uint256 cap,,) = engine.caps(marketId);
        uint256 after_ = valueUsd(totalCollateral + amount);
        if (after_ > cap || after_ > collateralCapUsd) revert CapExceeded();
        collateralOf[msg.sender] += amount; totalCollateral += amount; emit Deposited(msg.sender, amount); _in(collateral, amount);
    }
    function borrow(uint256 amount) external nonReentrant onlyAllowed {
        if (amount == 0) revert Zero();                                                 // B-02
        _accrue();
        uint256 v = valueUsd(collateralOf[msg.sender]);
        IsobathRiskEngine.Quote memory q = engine.quote(marketId, v);
        uint256 sc = (amount * 1e18 + debtIndex - 1) / debtIndex;                       // rounded up: the borrower owes the dust
        // V10: check the debt that will really be recorded (rounded up), so even a dust loan never opens below 100%
        if (_toDebt(scaledDebtOf[msg.sender] + sc, debtIndex) * 10_000 > v * q.ltvBps) revert AboveLtv();
        (uint256 cap,,) = engine.caps(marketId);
        // V12: the global cap uses the same rounded-up recorded debt as the individual check
        if (_toDebt(totalScaledDebt + sc, debtIndex) * 10_000 > cap * q.ltvBps) revert CapExceeded();
        if (amount > cash) revert Liquidity();
        scaledDebtOf[msg.sender] += sc; totalScaledDebt += sc; cash -= amount;
        emit Borrowed(msg.sender, amount, q.ltvBps); _out(usdc, msg.sender, amount);
    }
    function repay(uint256 amount) external nonReentrant { _repay(msg.sender, amount); }
    /// V13: repay `who`'s debt with the caller's USDC (the caller pays, `who` owes less). Open to everyone, like repay().
    function repayFor(address who, uint256 amount) external nonReentrant { if (who == address(0)) revert Zero(); _repay(who, amount); }
    function _repay(address who, uint256 amount) internal {
        if (amount == 0) revert Zero();                                                 // B-02
        _accrue();
        uint256 d = debtOf(who);
        uint256 x = amount > d ? d : amount;
        if (x == 0) revert Zero();
        // V9: a repay so small that it removes no scaled debt (cut == 0) is refused instead of being taken for nothing
        if (_reduceDebtOf(who, x) == 0) revert Zero();
        cash += x; emit Repaid(who, x); _in(usdc, x);
    }
    function withdrawCollateral(uint256 amount) external nonReentrant {
        if (amount == 0) revert Zero();                                                 // B-02
        _accrue();
        uint256 left = collateralOf[msg.sender] - amount;
        uint256 d = debtOf(msg.sender);
        if (d > 0) {
            uint256 v = valueUsd(left);
            IsobathRiskEngine.Quote memory q = engine.quote(marketId, v);
            if (d * 10_000 > v * q.ltvBps) {
                // V10: a position above maxSizeChunks has LTV 0 (R-04) and could never shrink while in debt. It may still
                // withdraw if what is left stays at least 20% above its liquidation threshold (health >= 12_000).
                (,,,,,,,, uint32 maxSizeChunks) = engine.params(marketId);
                // V12 (bounty): uses the unfloored threshold, so the engine's 50% floor never loosens a withdrawal
                if (q.n <= maxSizeChunks || q.chunkUsd == 0 || v * q.rawLtBps < d * 12_000) revert AboveLtv();
            }
        }
        collateralOf[msg.sender] = left; totalCollateral -= amount; emit CollateralWithdrawn(msg.sender, amount); _out(collateral, msg.sender, amount);
    }

    /* ---------- liquidation: one depth-sized chunk per call ---------- */
    function healthBps(address who) public view returns (uint256) {
        uint256 d = currentDebt(who); if (d == 0) return type(uint256).max;   // F-02: includes pending interest
        uint256 v = valueUsd(collateralOf[who]);
        return v * engine.quote(marketId, v).ltBps / d;   // < 10_000 => liquidatable
    }
    function liquidate(address who, uint256 maxRepay) external nonReentrant {
        if (maxRepay == 0) revert Zero();                                               // B-02
        _accrue();
        if (healthBps(who) >= 10_000) revert Healthy();
        IsobathRiskEngine.Quote memory q = engine.quote(marketId, valueUsd(collateralOf[who]));
        (uint16 bonusBps,,,,,,,,) = engine.params(marketId);
        uint256 debt = debtOf(who);
        uint256 px = price();
        uint256 coll = collateralOf[who];
        uint256 repayAmt;
        uint256 seize;
        // V10: exact comparison of collateral value and debt (no floor/ceil window at the boundary)
        bool underwater = coll * px < debt * 1e2 * collScale;
        if (underwater) {
            // B-10 (bounty): the position is underwater. It is always closed in this call: the liquidator takes ALL the
            // collateral, and the debt that is left is written off below. A partial sized to leave dust collateral would
            // delay the write-off, so it is refused (RepayFull) whatever maxRepay is. The underwater branch does not use
            // the chunk, so it runs even when the depth report is empty (V10).
            seize = coll;
            repayAmt = _underwaterRepay(coll * px / 1e2 / collScale, debt, bonusBps);
            if (repayAmt > maxRepay) revert RepayFull();
        } else {
            // F-01 (bounty): with no reported depth there is nothing to price a partial liquidation against. Refuse it
            // instead of skipping the one-chunk cap, so an empty depth report can never close a healthy loan in full.
            if (q.chunkUsd == 0) revert NoDepth();
            repayAmt = debt;
            // V12 (bounty): the chunk bounds what is SOLD, bonus included, so the repayment is chunk / (1 + bonus)
            uint256 chunkRepay = q.chunkUsd * 10_000 / (10_000 + uint256(bonusBps));
            if (repayAmt > chunkRepay) repayAmt = chunkRepay;
            if (repayAmt > maxRepay) repayAmt = maxRepay;
            seize = repayAmt * (10_000 + uint256(bonusBps)) * 1e2 * collScale / (10_000 * px);
        }
        if (!underwater && repayAmt < debt && _belowBonusAfter(who, coll, seize, repayAmt, bonusBps)) {
            // B-05 / B-06 / B-09: the position is still solvent, but this liquidation would leave it below 100% + bonus
            // (its equity is smaller than the bonus), where the next call could write debt off. However the repay is sized,
            // such a position is only closed in full: the liquidator repays the whole debt and the bonus is capped at the
            // equity, so nothing can be written off afterwards.
            if (maxRepay < debt) revert RepayFull();
            repayAmt = debt;
            seize = repayAmt * (10_000 + uint256(bonusBps)) * 1e2 * collScale / (10_000 * px);
            if (seize > coll) seize = coll;
        } else if (seize > coll) {
            seize = coll;                                    // solvent and repaying the whole debt: the bonus is capped
        }
        if (repayAmt == 0 && seize == 0) revert Zero();      // dust collateral may still be seized to close a bad position
        if (!underwater && seize == 0) revert Zero();        // V12: a solvent liquidation must take some collateral
        if (repayAmt > 0) {
            // V9: a partial liquidation too small to remove any scaled debt cannot take collateral for nothing.
            // (When all the collateral is seized, whatever debt is left is written off just below.)
            if (_reduceDebtOf(who, repayAmt) == 0 && seize < coll) revert Zero();
            cash += repayAmt;
        }
        collateralOf[who] = coll - seize; totalCollateral -= seize;
        emit Liquidated(who, msg.sender, repayAmt, seize);
        // R-03: debt left with no collateral behind it is written off (lenders absorb it) instead of inflating totalAssets
        if (coll == seize && scaledDebtOf[who] > 0) {
            uint256 bad = debtOf(who); totalScaledDebt -= scaledDebtOf[who]; scaledDebtOf[who] = 0; emit BadDebt(who, bad);
        }
        if (repayAmt > 0) _in(usdc, repayAmt);               // V12: no zero-value token calls on dust write-offs
        if (seize > 0) _out(collateral, msg.sender, seize);
    }

    /// V10 (bounty, bonus cliff): what the liquidator pays for ALL the collateral of an underwater position worth v with
    /// debt `debt`. The full bonus would be v - v/(1+bonus); the bonus taken shrinks with the shortfall s = debt - v:
    /// bonusTaken = fullBonus * s / (s + fullBonus). Just below 100% the liquidator pays almost the full value (nothing
    /// extra is written off, continuous with the solvent side); deep underwater the bonus approaches the full 5%.
    function _underwaterRepay(uint256 v, uint256 debt, uint16 bonusBps) internal pure returns (uint256) {
        uint256 fullBonus = v - v * 10_000 / (10_000 + uint256(bonusBps));
        uint256 s = debt > v ? debt - v : 0;
        uint256 taken = s + fullBonus == 0 ? 0 : fullBonus * s / (s + fullBonus);
        return v - taken;
    }

    /// B-09 (bounty): true if a partial liquidation would leave the position below 100% + bonus. Uses the debt that will
    /// really remain, with the same rounding as _reduceDebtOf and debtOf, so a repay sized to the boundary cannot slip by.
    function _belowBonusAfter(address who, uint256 coll, uint256 seize, uint256 repayAmt, uint16 bonusBps) internal view returns (bool) {
        uint256 left = seize >= coll ? 0 : coll - seize;
        uint256 sc = scaledDebtOf[who];
        uint256 cut = repayAmt * 1e18 / debtIndex; if (cut > sc) cut = sc;
        uint256 remDebt = _toDebt(sc - cut, debtIndex);
        return valueUsd(left) * 10_000 < remDebt * (10_000 + uint256(bonusBps));
    }

    function _in(IERC20 t, uint256 a) internal { if (!t.transferFrom(msg.sender, address(this), a)) revert TransferFailed(); }
    function _out(IERC20 t, address to, uint256 a) internal { if (!t.transfer(to, a)) revert TransferFailed(); }
}
