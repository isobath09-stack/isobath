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
///         liquidations are capped at one depth-sized chunk per call so each sale fits what the book can absorb.
///         GUARDED BETA: supply, deposit and borrow are limited to allow-listed wallets (until `open` is set) and to
///         hard owner-set caps on total supply and total collateral value. Repay, withdraw and liquidate stay open to
///         everyone, so funds can always leave. STATUS: compiled and tested (contracts/test); internal security review
///         fixes applied (see SECURITY-REVIEW.md); not externally audited.
contract IsobathMarket {
    IERC20 public immutable collateral;
    IERC20 public immutable usdc;
    IsobathRiskEngine public immutable engine;
    bytes32 public immutable marketId;
    uint256 private immutable collScale;   // 10**collateral decimals

    // lenders (share accounting) and borrowers
    uint256 public totalShares; uint256 public totalDebt; uint256 public lastAccrual; uint256 public totalCollateral;
    mapping(address => uint256) public shares;
    mapping(address => uint256) public collateralOf;
    mapping(address => uint256) public debtOf;      // principal + accrued, scaled via debtIndex
    uint256 public debtIndex = 1e18;
    mapping(address => uint256) private debtIndexAt;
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
    error Reentrant(); error Zero(); error CapExceeded(); error AboveLtv(); error Healthy(); error Liquidity(); error TransferFailed(); error NoDepth();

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
    function price() public view returns (uint256 priceE8) { return engine.report(marketId).priceE8; }
    function valueUsd(uint256 collAmount) public view returns (uint256) { return collAmount * price() / 1e2 / collScale; } // USDC e6

    /* ---------- interest (kinked utilisation curve, simple index) ---------- */
    function totalAssets() public view returns (uint256) { return _cash() + totalDebt; }
    function _cash() internal view returns (uint256) { (bool ok, bytes memory d) = address(usdc).staticcall(abi.encodeWithSignature("balanceOf(address)", address(this))); return ok ? abi.decode(d, (uint256)) : 0; }
    function borrowRatePerYearE18() public view returns (uint256) {
        uint256 ta = totalAssets(); uint256 u = ta == 0 ? 0 : totalDebt * 1e18 / ta;
        uint256 kink = 0.8e18;
        return u <= kink ? 0.02e18 + 0.08e18 * u / kink : 0.10e18 + 1.5e18 * (u - kink) / (1e18 - kink);
    }
    function _accrue() internal {
        uint256 dt = block.timestamp - lastAccrual; if (dt == 0) return;
        uint256 growth = borrowRatePerYearE18() * dt / 365 days;
        totalDebt += totalDebt * growth / 1e18; debtIndex += debtIndex * growth / 1e18; lastAccrual = block.timestamp;
    }
    /// R-01: per-borrower debt and totalDebt round separately; never let a full repayment underflow totalDebt.
    function _reduceDebt(uint256 x) internal { totalDebt = x > totalDebt ? 0 : totalDebt - x; }
    /// F-02 (bounty): debt including interest accrued since the last state-changing call, for views.
    function currentDebt(address who) public view returns (uint256) {
        uint256 d = debtOf[who]; uint256 at = debtIndexAt[who];
        if (d == 0 || at == 0) return d;
        uint256 idx = debtIndex + debtIndex * (borrowRatePerYearE18() * (block.timestamp - lastAccrual) / 365 days) / 1e18;
        return at == idx ? d : d * idx / at;
    }
    function _syncDebt(address who) internal { uint256 at = debtIndexAt[who]; if (at != 0 && at != debtIndex) debtOf[who] = debtOf[who] * debtIndex / at; debtIndexAt[who] = debtIndex; }

    /* ---------- lenders ---------- */
    function supply(uint256 assets) external nonReentrant onlyAllowed {
        if (assets == 0) revert Zero(); _accrue();
        uint256 ta = totalAssets();
        if (ta + assets > supplyCap) revert CapExceeded();
        uint256 sh = assets * (totalShares + VIRTUAL_SHARES) / (ta + VIRTUAL_ASSETS);
        if (sh == 0) revert Zero();
        shares[msg.sender] += sh; totalShares += sh; emit Supplied(msg.sender, assets, sh); _in(usdc, assets);
    }
    function withdraw(uint256 sh) external nonReentrant {
        _accrue(); uint256 assets = sh * (totalAssets() + VIRTUAL_ASSETS) / (totalShares + VIRTUAL_SHARES);
        if (assets > _cash()) revert Liquidity();
        shares[msg.sender] -= sh; totalShares -= sh; emit Withdrawn(msg.sender, assets, sh); _out(usdc, msg.sender, assets);
    }

    /* ---------- borrowers ---------- */
    function deposit(uint256 amount) external nonReentrant onlyAllowed {
        if (amount == 0) revert Zero();
        (uint256 cap,,) = engine.caps(marketId);
        uint256 after_ = valueUsd(totalCollateral + amount);
        if (after_ > cap || after_ > collateralCapUsd) revert CapExceeded();
        collateralOf[msg.sender] += amount; totalCollateral += amount; emit Deposited(msg.sender, amount); _in(collateral, amount);
    }
    function borrow(uint256 amount) external nonReentrant onlyAllowed {
        _accrue(); _syncDebt(msg.sender);
        uint256 v = valueUsd(collateralOf[msg.sender]);
        IsobathRiskEngine.Quote memory q = engine.quote(marketId, v);
        if ((debtOf[msg.sender] + amount) * 10_000 > v * q.ltvBps) revert AboveLtv();
        (uint256 cap,,) = engine.caps(marketId);
        if ((totalDebt + amount) * 10_000 > cap * q.ltvBps) revert CapExceeded();
        if (amount > _cash()) revert Liquidity();
        debtOf[msg.sender] += amount; totalDebt += amount; emit Borrowed(msg.sender, amount, q.ltvBps); _out(usdc, msg.sender, amount);
    }
    function repay(uint256 amount) external nonReentrant {
        _accrue(); _syncDebt(msg.sender);
        uint256 x = amount > debtOf[msg.sender] ? debtOf[msg.sender] : amount;
        debtOf[msg.sender] -= x; _reduceDebt(x); emit Repaid(msg.sender, x); _in(usdc, x);
    }
    function withdrawCollateral(uint256 amount) external nonReentrant {
        _accrue(); _syncDebt(msg.sender);
        uint256 left = collateralOf[msg.sender] - amount;
        if (debtOf[msg.sender] > 0) { uint256 v = valueUsd(left); if (debtOf[msg.sender] * 10_000 > v * engine.quote(marketId, v).ltvBps) revert AboveLtv(); }
        collateralOf[msg.sender] = left; totalCollateral -= amount; emit CollateralWithdrawn(msg.sender, amount); _out(collateral, msg.sender, amount);
    }

    /* ---------- liquidation: one depth-sized chunk per call ---------- */
    function healthBps(address who) public view returns (uint256) {
        uint256 d = currentDebt(who); if (d == 0) return type(uint256).max;   // F-02: includes pending interest
        uint256 v = valueUsd(collateralOf[who]);
        return v * engine.quote(marketId, v).ltBps / d;   // < 10_000 => liquidatable
    }
    function liquidate(address who, uint256 maxRepay) external nonReentrant {
        _accrue(); _syncDebt(who);
        if (healthBps(who) >= 10_000) revert Healthy();
        IsobathRiskEngine.Quote memory q = engine.quote(marketId, valueUsd(collateralOf[who]));
        (uint16 bonusBps,,,,,,,,) = engine.params(marketId);
        // F-01 (bounty): with no reported depth there is nothing to price a liquidation against. Refuse it instead of
        // skipping the one-chunk cap, so an empty depth report can never close a healthy loan in full.
        if (q.chunkUsd == 0) revert NoDepth();
        uint256 repayAmt = debtOf[who];
        if (repayAmt > q.chunkUsd) repayAmt = q.chunkUsd;
        if (repayAmt > maxRepay) repayAmt = maxRepay;
        uint256 px = price();
        uint256 seize = repayAmt * (10_000 + uint256(bonusBps)) * 1e2 * collScale / (10_000 * px);
        uint256 coll = collateralOf[who];
        // R-03: when the position is underwater, the liquidator pays only what the remaining collateral is worth
        if (seize > coll) { seize = coll; repayAmt = coll * px * 10_000 / ((10_000 + uint256(bonusBps)) * 1e2 * collScale); }
        debtOf[who] -= repayAmt; _reduceDebt(repayAmt);
        collateralOf[who] = coll - seize; totalCollateral -= seize;
        emit Liquidated(who, msg.sender, repayAmt, seize);
        // R-03: debt left with no collateral behind it is written off (lenders absorb it) instead of inflating totalAssets
        if (coll == seize && debtOf[who] > 0) { uint256 bad = debtOf[who]; debtOf[who] = 0; _reduceDebt(bad); emit BadDebt(who, bad); }
        _in(usdc, repayAmt); _out(collateral, msg.sender, seize);
    }

    function _in(IERC20 t, uint256 a) internal { if (!t.transferFrom(msg.sender, address(this), a)) revert TransferFailed(); }
    function _out(IERC20 t, address to, uint256 a) internal { if (!t.transfer(to, a)) revert TransferFailed(); }
}
