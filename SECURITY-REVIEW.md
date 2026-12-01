# Isobath internal security review: round 1

**Scope:** `contracts/src/IsobathMarket.sol`, `IsobathRiskEngine.sol`, `KeeperDepthSource.sol` (Solidity 0.8.24).
**Method:** line-by-line manual review, attack-scenario tests in `contracts/test/Isobath.t.sol`, invariant reasoning on accounting.
**Status:** this is an internal review by the Isobath team, **not an external audit**. Internal review can miss bugs.

## Summary

| ID | Severity | Contract | Finding | Status |
|---|---|---|---|---|
| R-01 | Medium | Market | Full repayment could underflow `totalDebt` (rounding) and lock the last borrower | Fixed, test `test_R01_*` |
| R-02 | Medium | Market | First-depositor donation attack on lender shares | Fixed, test `test_R02_*` |
| R-03 | Medium | Market | Underwater liquidation overcharged the liquidator; bad debt stayed in `totalAssets` | Fixed, test `test_R03_*` |
| R-04 | Medium | Risk engine | A position past `maxSizeChunks` got LT 0 and became instantly liquidatable | Fixed, test `test_R04_*` |
| R-05 | Low | Risk engine | A non-cumulative depth report made `depthAt`/`impactBps` revert, freezing the market | Fixed, test `test_R05_*` |
| R-06 | Low | Market | `setOwner(address(0))` would lock the guard forever | Fixed, test `test_R06_*` |
| R-07 | Low | Oracle | After a >20% move while the keeper is offline, every new report is rejected | Runbook below |
| R-08 | Info | All | Admin keys are single wallets; the keeper is trusted | Documented |
| R-09 | Info | Market | Donations count towards `supplyCap`; global borrow cap uses the borrower's own LTV | Accepted |

## Findings

**R-01 · `totalDebt` underflow on full repayment.** Each borrower's debt is compounded with `debtIndex`, while `totalDebt` is compounded step by step. Both round down, but differently, so the sum of individual debts can exceed `totalDebt` by a few wei. The last full `repay` (or `liquidate`) would then revert on `totalDebt -= x`.
*Fix:* `_reduceDebt()` clamps at zero.

**R-02 · Share inflation (donation) attack.** `totalAssets()` reads the market's USDC balance, so the first lender could supply 1 unit, send USDC directly to the market, and make the next lender's `supply` mint 0 shares, keeping their deposit.
*Fix:* virtual shares and assets (`1e6` / `1`) in `supply` and `withdraw`, plus `supply` reverts when it would mint 0 shares. The attack now costs the attacker far more than it can take.

**R-03 · Underwater liquidations.** When the collateral left was worth less than one chunk plus bonus, the liquidator still paid the full chunk but received only the remaining collateral, so nobody would liquidate. Any debt left with no collateral stayed in `totalDebt`, overstating lender balances.
*Fix:* when seizure is capped, the repaid amount is reduced to what the collateral is worth. Debt left with zero collateral is written off (`BadDebt` event), so lenders' share price reflects the loss.

**R-04 · Liquidation cliff at `maxSizeChunks`.** `quote()` returned an empty quote (LT = 0) for positions larger than `maxSizeChunks` chunks. A price rise or a drop in reported depth could push a healthy loan over that line and make it liquidatable at once.
*Fix:* such positions get LTV 0 (no new borrowing), but the liquidation threshold is still computed from impact. That already makes very large positions conservative, without a cliff.

**R-05 · Malformed depth report.** `depthAt` and `impactBps` assume cumulative (non-decreasing) bands. A keeper bug posting a smaller band after a larger one caused an arithmetic underflow, so `quote()` reverted and borrows, collateral withdrawals with debt, and liquidations all stopped.
*Fix:* bands are clamped to be non-decreasing when read.

**R-06 · Zero owner.** `setOwner(address(0))` would have made `setGuard`/`setAllowed` unusable forever.
*Fix:* rejected.

**R-07 · Oracle circuit breaker can get stuck (runbook).** `KeeperDepthSource` rejects a report whose price moved more than `maxPriceJumpBps` (20%) from the previous one. If the keeper is offline during a larger move, every new report is rejected. Reads then go stale after `maxAge`, and borrows and liquidations stop until governance acts. Repay and lender withdrawals keep working.
*Runbook:* governance calls `setParams(maxAge, higherJump)`, the keeper posts the current price, then governance restores 2000 bps. The deployed oracle is not changed in this round.

**R-08 · Trust assumptions.** The market owner sets caps and the allow-list. Risk-engine governance sets risk parameters within the bounds checked in `setParams`. One keeper key signs reports. All are single wallets today. A compromised keeper can post wrong prices, limited to 20% per report. Planned: multisig for owner and governance, more keepers, then the HyperCore precompile.

**R-09 · Accepted.** USDC sent directly to the market raises `totalAssets` and can fill `supplyCap` early; the owner can raise the cap. The global borrow cap check uses the borrowing position's LTV; it is conservative for small positions and has no security impact.

## How to reproduce

```
cd contracts
forge test -vv
```

The six `test_R0x_*` tests describe each attack. Run against the pre-review contracts, R-02, R-03, R-04, R-05 and R-06 fail: the attack works there.

## Deployment note

The contracts deployed in the private beta (engine `0x4A3c…d7c9`, market `0xc9d1…9E53`) predate these fixes. Beta exposure is the founder's own funds under hard caps. The fixed engine and market will be deployed as new contracts. The beta loan will be closed on the old market first.
