# Isobath internal security review: round 1

**Scope:** `contracts/src/IsobathMarket.sol`, `IsobathRiskEngine.sol`, `KeeperDepthSource.sol` (Solidity 0.8.24).
**Method:** line-by-line manual review, attack-scenario tests in `contracts/test/Isobath.t.sol`, invariant reasoning on accounting, and automated analysis with Slither.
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
| F-01 | Medium (critical impact, low likelihood) | Market + keeper | Zero-depth report bypassed the one-chunk cap and made healthy loans liquidatable (bug bounty) | Fixed, test `test_F01_*` |
| F-02 | Low | Market | `healthBps()` view ignored pending interest (bug bounty) | Fixed, test `test_F02_*` |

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

**R-07 · Oracle circuit breaker can get stuck (runbook).** `KeeperDepthSource` rejects a report whose price moved more than `maxPriceJumpBps` (20%) from the previous one. If the keeper is offline during a larger move, every new report is rejected. Reads then go stale after `maxAge`, and borrows, liquidations and collateral deposits stop until governance acts (a stale report also blocks `deposit()`, because the collateral cap reads the depth report; credit: Akrai). Repay and lender withdrawals keep working, and liquidations are paused at the same time, so a borrower who cannot top up cannot be liquidated either. Since 2 Dec 2026 the keeper walks the price in breaker-legal 19% steps, so a large move no longer needs governance while the keeper is online. Until a fresh report lands, the market uses the last valid price for up to `maxAge` (keeper-lane assumption).
*Runbook:* governance calls `setParams(maxAge, higherJump)`, the keeper posts the current price, then governance restores 2000 bps. The deployed oracle is not changed in this round.

**R-08 · Trust assumptions.** The market owner sets caps and the allow-list. Risk-engine governance sets risk parameters within the bounds checked in `setParams`. One keeper key signs reports. All are single wallets today. A compromised keeper can post wrong prices, limited to 20% per report. Planned: multisig for owner and governance, more keepers, then the HyperCore precompile.

**R-09 · Accepted.** USDC sent directly to the market raises `totalAssets` and can fill `supplyCap` early; the owner can raise the cap. The global borrow cap check uses the borrowing position's LTV; it is conservative for small positions and has no security impact.

## Automated analysis: Slither

Slither 0.11.6 (102 detectors) was run on `contracts/src` after the fixes above. It reported **39 results: 0 High, 14 Medium, 18 Low, 6 Informational, 1 Optimization**. The raw output is in [`contracts/slither-report.md`](contracts/slither-report.md). Each result was triaged by hand; **none is an exploitable vulnerability**.

| Slither IDs | Detector | Triage |
|---|---|---|
| 0–3 | divide-before-multiply (Medium) | Rounding of at most 1e-18 per second of interest and 0.000001 USDC on the chunk size. Accepted. |
| 4–6 | incorrect-equality (Medium) | Intended checks (`debt == 0`, `dt == 0`, collateral fully seized). Not attacker-controllable. False positive. |
| 7–10 | uninitialized-local (Medium) | Loop accumulators intentionally start at zero. False positive. |
| 11–13 | unused-return (Medium) | Tuple destructuring that reads only the needed field. False positive. |
| 14–15 | events-access, events-maths (Low) | Oracle governance and parameter changes emit no event. Accepted for the deployed oracle; added in the next oracle version. |
| 16–20 | missing-zero-check (Low) | Constructor arguments are set by the deploy scripts, which read them from a checked keystore. `KeeperDepthSource.setGovernance` has no zero check; governance is a single careful wallet today (see R-08). Accepted. |
| 21–31 | timestamp (Low) | `block.timestamp` is used for oracle staleness and interest only. A sequencer can shift it by seconds, which cannot change an outcome materially. Accepted. |
| 32 | low-level-calls (Info) | `_cash()` reads the USDC balance with a `staticcall`. Intended. |
| 33–37 | naming, unindexed events (Info) | Style only. Event indexing added in the redeployed engine and market. |
| 38 | immutable-states (Optimization) | `IsobathRiskEngine.governance` has no setter. Made `immutable` in the redeployed engine. |


## Bug bounty findings

**F-01 · Medium: critical impact, low likelihood (bug bounty, reported 1 Dec 2026) · Zero-depth report bypasses the one-chunk liquidation cap.** A validly signed report with zero bid depth made `quote()` return `chunkUsd = 0` and `ltBps = 0`. Every borrower then showed health 0, and `liquidate()` skipped the chunk cap (`q.chunkUsd > 0` guard), so anyone could close a healthy loan in full in one call and take the 5% bonus. Principal was not at risk, and no loans were open on the live market when it was reported.
*Rating:* the impact is critical, but it could only trigger after the keeper posted an empty depth report, which an attacker cannot force. Rated Medium overall and paid at the Medium maximum (50 USDC).
*Fix:* `liquidate()` reverts with `NoDepth()` when there is no depth to price against, and the cap always applies. The keeper (server and site) refuses to post a report with an empty or non-cumulative band. Tests `test_F01_*`. The keeper fix is live, and the market fix is live in HYPE market v3 (`0x1Fa048AcC11378acf067CA344B130dA17038dca1`).

**F-02 · Low (same report) · `healthBps()` view ignored pending interest.** The view read `debtOf` without the interest accrued since the last interaction, so positions looked healthier than they were. On-chain enforcement was already correct.
*Fix:* new `currentDebt()` view; `healthBps()` uses it. Test `test_F02_*`.

Thanks to the researcher who reported both privately with a working proof of concept.

**Reports of 30 November - 2 December 2026 (fixed in HYPE markets v4 to v10).** Many independent researchers sent reports, several of them about the same issues. Each issue is credited to its first report; later reports of the same issue are duplicates.

- **B-01 · Low · Interest on `totalDebt` rounded to zero under frequent accruals.** On a small market, `totalDebt * growth / 1e18` floored to zero when something accrued every few seconds, while each borrower's debt kept growing through `debtIndex`. Lenders saw no interest until the last repayment. First reported via GitHub (GHSA-vj8j), then again by several researchers as duplicates. *Fix:* debt is stored in index-scaled units (`scaledDebtOf`, `totalScaledDebt`); total debt is derived from the same index, so it cannot drift. Test `test_B01_*`.
- **B-02 · Low · Zero-amount calls.** `repay(0)`, `withdraw(0)` and similar were accepted and could force accruals for free. *Fix:* every entry point rejects zero amounts. Test `test_B02_*`.
- **B-03 · Low · Interest rate read the raw USDC balance.** A direct transfer to the market lowered utilisation and the rate applied to the whole elapsed period. The donation goes to lenders, so it is not profitable except after very long idle periods at high utilisation. *Fix:* the market tracks the USDC it holds internally (`cash`); direct transfers are ignored. Test `test_B03_*`.
- **B-04 · Low · Idle collateral could fill the global collateral cap and block a top-up before liquidation.** The victim could still repay, and the live cap made it costly. *Fix (v4):* a borrower with open debt could always add collateral (test `test_B04_*`). This exemption was removed in v8 because it could bypass the collateral caps (B-07, B-08): since v8 every deposit is subject to the caps and to `onlyAllowed`, and a borrower protects a loan with `repay()`, which is always open (wording corrected thanks to agiex).
- **B-05 · Medium · Bad-debt write-off on a solvent position (GHSA-hxmr).** When a position's equity was smaller than the 5% liquidation bonus, `liquidate()` took all the collateral, reduced the repayment and wrote off the rest of the debt, even though the collateral covered it. A borrower could self-liquidate to keep the write-off. *Fix (v5):* if the collateral is worth at least the debt, the liquidator must repay the whole debt (`RepayFull`), so the bonus is capped at the real equity and nothing is written off. Test `test_B05_*`. Paid 50 USDC.
- **B-06 · Medium · B-05 bypass with a sized partial liquidation.** A liquidator (or the borrower) could size `maxRepay` so that the seized collateral stayed just below the whole collateral. The B-05 check never triggered, the position was left with dust collateral and real debt, and a second liquidation wrote that debt off. *Fix (v6):* a liquidation of a solvent position that would leave it underwater must repay the whole debt (`RepayFull`), however the repay is sized. Test `test_B06_*`.
- **B-07 · Medium · A dust loan bypassed the collateral caps.** The B-04 exemption let any borrower with open debt deposit past both collateral caps, so 1 micro-USDC of debt unlocked unlimited collateral: an oversized position beyond what the book can liquidate, and new depositors blocked with `CapExceeded`. *Fix (v7):* a borrower could top up past the caps only while their collateral stayed within 3x their own debt; replaced in v8 (see B-08). Test `test_B07_*`.
- **B-08 · Medium · The v7 3x top-up rule could be looped and outlived the loan.** The rule was checked only at deposit: a borrower could borrow, top up past the cap, repay, and keep collateral above the cap with no debt, or loop borrow and top-up across wallets. *Fix (v8):* the collateral caps bind every deposit, with no exemption. A borrower facing a full cap protects the loan with `repay()`, which is always open, and the owner can raise the caps. Tests `test_B04_*`, `test_B08_*`.
- **B-09 · Medium · B-06 bypassed through debt rounding (Saroka).** The B-06 guard used `debt - repayAmt` as the remaining debt, but `_reduceDebtOf` floors the scaled cut while `debtOf` rounds up, so a repay sized to the boundary left the position 1 micro-USDC underwater, and a second call wrote debt off. The 100% bound was also too weak. *Fix (v8):* the guard uses the exact remaining debt and requires the position to keep at least 100% + bonus after a partial liquidation; otherwise the whole debt must be repaid. Test `test_B09_*`.
- **B-10 · Medium · Underwater partial liquidation delayed the bad-debt write-off (Saroka).** On a position already underwater, the B-06/B-09 guard did not apply: a liquidator could size `maxRepay` so the seized collateral stayed just below the whole collateral. No write-off happened, `totalAssets` kept counting the bad debt, and a lender (for example the liquidator) could withdraw in full at the inflated share price while the remaining lenders absorbed the whole loss. This also showed that the earlier "lender exits before the write-off" report was reachable at live caps. *Fix (v9):* an underwater liquidation always seizes all the collateral, the liquidator pays what it is worth less the bonus, and the remaining debt is written off in the same call; any partial is refused with `RepayFull`. Test `test_B10_*`. Scope of the fix: v9 removes the window *during* a liquidation; before the first liquidation call, bad debt is not yet recognised and a lender can still exit at the pre-loss share price, as in any pooled lending market (see the 3 Dec reports below).
- **V9 hardening.** A zero oracle price is refused (`NoPrice`); a `repay` or a partial liquidation too small to remove any scaled debt (cut == 0) reverts instead of being taken for nothing (credited as Low to the researchers who reported the dust repay); the stale header comment about collateral top-ups is corrected. Tests `test_V9_*`.
- **Duplicates / already fixed (2 Dec):** utilisation repricing by USDC donation (= B-03, fixed in v4); `withdrawCollateral` reverting on oversized positions (already reported via GitHub advisories, fix planned for the next risk engine).
- **Low · Liquidation threshold is not monotone at chunk boundaries (GHSA-cf6f).** The ceil() step in the number of chunks makes LT drop slightly when a position crosses a multiple of one chunk. Not reachable on the live market (collateral cap $15,000, one chunk about $3.2M). Fix planned for the next risk engine. Reward 20 USDC for a new, well-documented finding.
- **Informational · `bonusBps` has no upper bound in `setParams`.** Governance-only, covered by R-08 (single admin key), out of scope. Planned for the next risk engine version.

**Reports of 3 December 2026 (market v9).** GitHub's advisory form was rate-limited for many researchers, so most of these arrived by direct message. The market items were fixed in **market v10** (3 Dec 2026, tests `test_V10_*`); the risk-engine, oracle and keeper items are planned or live as noted. Credit goes to the first report of each item; the many later variants are duplicates and are listed under [Known issues](SECURITY.md#known-issues).

- **Low · Liquidation bonus cliff at collateral value == debt (first reported by OxPARXZz).** Just above 100% the B-05/B-09 guard caps the bonus at the borrower's equity; just below, the R-03 branch pays the liquidator the full bonus out of the shortfall. Nobody can force the crossing, and the incentive is needed to close underwater positions, but the jump is abrupt. The floor/ceil rounding of the `valueUsd(coll) < debt` check moves the line by 1 micro-USDC (Nyd). *Fixed in v10:* the bonus taken is `fullBonus · s / (s + fullBonus)` for a shortfall `s`, and the split uses `coll · price < debt · 1e2 · collScale`. Test `test_V10_barelyUnderwater*`.
- **Low · `NoDepth` runs before the underwater branch (first reported by Gyookeresss).** The v9 underwater branch does not use the chunk, but an empty depth report still blocks it. Needs an empty report, which the keeper refuses. *Fixed in v10:* `NoDepth` applies to the solvent branch only.
- **Low · Stepped price walk is not atomic.** Since the keeper walks a move over 20% in 19% steps, one transaction per step, an intermediate price is usable for a few seconds. *Planned:* post all steps in one transaction through a batch relayer.
- **Low · Dust rounding at opening and in partial liquidations (Conan).** With a few micro-USDC of collateral, the rounded-up debt can open a loan below 100%; a liquidation of 2 raw units can remove 1 unit of debt. Impact of 1 micro-USDC per call. *Fixed in v10:* `borrow()` checks the rounded-up debt it records (test `test_V10_dustBorrow*`). Sizing partial liquidations from the debt actually removed stays planned (1 micro-USDC per call). Conan also contributed an invariant and fuzz suite.
- **Low · Model approximations in the risk engine.** The tail buffer scales the hourly worst fall by √(unwind/60) instead of the worst fall over the unwind window; the average impact is taken as worst/2, which equals the band-by-band average only for uniform depth (on the live book it is more conservative). *Planned:* both computed exactly in the next engine; the README wording is corrected.
- **Low · Per-position LTV and address splitting (mamakeher-lab).** Splitting a position across addresses gets the small-position LTV on each part (R-09). No effect at live caps; the market-wide caps bound the total.
- **Low · Thin or dust depth saturates LT to 0.** A keeper report with absurdly small but non-zero bands makes the chunk tiny and LT 0. Trusted-keeper condition. *Live since 3 Dec:* the keeper refuses books under $10,000 within 200 bps. *Planned:* an LT floor, and failing closed on malformed bands (take the minimum, or reject in `post()`).
- **Informational.** Interest compounds per accrual, as in Compound and Aave (the "simple index" comment is wrong; the site will show APY next to APR). `totalDebt` rounds down while each debt rounds up, which favours lenders by design (Ahmad Riyadi). `hcTime` is not validated in `post()` (planned). `maxAge` of 65 minutes was too long: since 3 Dec 2026 the keeper heartbeat is 5 minutes and `maxAge` is 15 minutes (live), and the keeper refuses reports with less than $10,000 of depth within 200 bps (live). `bonusBps` changes apply to open positions at once: a bound and a timelock are planned (governance, out of scope). `withdrawCollateral` above `maxSizeChunks` while in debt: since v10 allowed while the position stays at least 20% above its threshold (test `test_V10_oversized*`).
- **Out of scope (keeper key).** Reports that walk the price toward zero, or post any price, through keeper-signed reports (Learshy, and later variants).

**Later reports of 3 December 2026 (market v10).**

- **Informational · One partial liquidation sells up to (1 + bonus) × chunk (@dandysuper).** The chunk cap applies to the repayment and the seizure adds the bonus, so a call can sell 105% of the quoted chunk. At live kappa (25% of the depth at the chunk point) the sale still fits the book and the liquidator bears any extra impact. *Planned (next market):* cap the repayment at chunk / (1 + bonus).
- **Low · LT can fall as depth grows (@felixtaiwo12).** With a thin book, a larger chunk can raise the per-chunk impact faster than it cuts the chunk count, so the liquidation threshold drops when bids are added at a fixed position size (distinct from GHSA-cf6f). Needs depth within 250 bps under about $60,000 (live: about $15M). *Planned (next engine):* LT non-decreasing in depth.
- **Low · Perp price used for spot WHYPE collateral (Mylifechangefast).** The keeper prices WHYPE from the Hyperliquid perp book; a large perp–spot basis would misvalue collateral. Largely mitigated since 3 Dec by the keeper's 2% cross-check against Hyperliquid's spot-index `oraclePx`; depth measured on the perp book remains a design note.
- **Informational · Tokens sent directly to the market are stuck (Youngfather).** By design: the market ignores its own balance (R-02, B-03) and has no sweep, so the owner cannot move funds. A sweep limited to the unaccounted excess is noted for a future market.
- **Low · LT floor leaks into `withdrawCollateral()` (Saroka).** Engine v3 floors `ltBps` at 50% after computing LTV, but the market's oversized-position withdrawal exception reads the floored `ltBps`, so a position with no real unwind capacity can withdraw collateral down to about 2.4x its debt (v2 refused it). Unreachable at live caps (every position is one chunk). *Planned before any cap increase:* withdrawals use the unfloored threshold.
- **Informational · Market hardening for future deployments (Saroka).** A dust underwater write-off calls a zero-value `transferFrom` (fine with Elysium USDC); the global borrow-cap check uses floored `totalDebt()` while the individual check uses rounded-up debt (up to 1 micro-USDC per borrower); a solvent partial can pay with `seize == 0` (only reachable with low-decimal collateral). All planned for the next market.
- **Low · Utilisation spike forces a liquidation (cmiiw, first reported; a later 42-day variant credited as Informational).** Borrowing the last cash lifts the rate to 160% APR and pushes a borrower parked within about 2% of the threshold into liquidation by interest alone; in the 5-day example the attacker nets about $360 after its own interest. The documented rate curve (as in Aave and Compound) working as written. *Under consideration when caps grow:* a lower post-kink cap or time-weighted utilisation.
- **Low · `quote()` never sees an exhausted book (cmiiw).** For positions above one chunk, impact is extrapolated from the chunk impact and `impactBps(size)` is never evaluated, so a book smaller than the whole position (within 500 bps) is not seen and the position can read healthy. Needs the HYPE book within 500 bps to collapse from about $15M to $10,000. *Planned (next engine):* impact at least the direct impact of the full size.
- **Informational · Aggregate views ignore pending interest (cmiiw).** `totalDebt()`, `totalAssets()` and `borrowRatePerYearE18()` read the stored index; every state-changing path accrues first, so only displayed figures lag. *Planned:* project the pending index in the views.
- **Low · AMM depth extrapolated outside the tick range (Asher, @HackWithAsher).** `js/amm.js` applied the pool's active liquidity to every band up to 500 bps, though it only exists inside the current tick range; a $10,000 position over ±25 bps read up to 19x too deep at 500 bps, and the live pool estimate exceeded the USDC it held. Exploiting it needs the HYPE book within 200 bps to collapse from about $15M to the $10,000 keeper floor and caps far above today's; at live depth the AMM leg is a fraction of a percent. *Fixed (keeper, 3 Dec):* every AMM band is capped at the pool's USDC balance.
- **Low · Collateral price follows a walkable book mid (BoyD).** The keeper signs a depth-weighted price around the Hyperliquid mid and did not cross-check Hyperliquid's own oracle price. Walking the HYPE mid far enough to matter costs far more than the cap-bounded gain. *Fixed (keeper, 3 Dec):* no report is posted when the book price is more than 2% from Hyperliquid's oracle price.
- **Low · LT saturates on large appreciation with a thin book (Kirito).** The impact term is sized on the whole collateral, so a maximum-size position that appreciates about 55x, with the book at the $10,000 keeper floor, reads LT 0 and can be liquidated while far overcollateralised. Lenders are not harmed. *Fixed in risk engine v3 (market v11, 3 Dec):* the liquidation threshold never drops below 50%; LTV still uses the unfloored threshold, so the floor never allows more borrowing. Test `test_V3_ltFloor*`.
- **Informational · Rounding in `quote()` (ronaldddfrm).** The integer square root in the tail term and the floors in `impactBps()` (amplified by the permanent term) can overstate LTV by about 1 bp, a few bp on a cliff book; about $1 at live caps. *Partly fixed in risk engine v3:* impact and the final buffer keep precision and round up (test `test_V3_impactRoundsUp`). Floors remain in `unwindMin`, the tail radicand and the integer square root, so LTV can still be overstated by up to about 12 bps in edge cases (Saroka); ceiling versions are planned.
- **Informational · The browser keeper lacked the v10 sanity guards (@Brainrot_GG).** `js/keeper.js` could still sign on mainnet when a local `keeper.local.js` was present, with only the F-01 band check and a 50-minute heartbeat. It was not running (the public site has no keeper key and the operator uses the server keeper only), but the path existed. *Fixed:* the browser keeper no longer signs on mainnet; it posts only in rehearsal and otherwise watches.
- **Low · Spoofed depth in an honest keeper snapshot (@Brainrot_GG).** The keeper signs the public book as it is: the $10,000 depth floor has no matching ceiling, and nothing bounds how fast depth can rise between reports. Spoof bids (or concentrated AMM liquidity) placed while the real book is thin could raise the borrow limit, then be pulled before a fall. Needs the HYPE book within 250 bps to collapse from about $14M to about $1K, spoof bids that survive without being filled, and a 30–50% fall in HYPE; at live caps the extra lender loss over the honest path is about $1,300 at -50%. *Fixed (keeper, 3 Dec):* each posted band is the minimum seen over a rolling 30-minute window, so a spoof must stay exposed on the book for the whole window.
- **Low · Linear interpolation inside depth bands (@hotboydue444).** `depthAt()` and `impactBps()` interpolate linearly between bands, so a large bid at the far edge of the 200–500 bps band is partly counted at 250 bps, where the chunk is measured; a lumpy but truthful book inflates the chunk, LT and caps. No excess borrow at current caps, and on the live HYPE book the distortion is a few percent, but the model gap is real. *Planned:* step depth (only what lies within the queried bps) and far-edge impact in the next risk engine; since 3 Dec the keeper caps the 500 bps band so interpolation cannot exceed the real depth at the chunk point (live).
- **Informational · No close factor.** At current caps one chunk exceeds any position, so a liquidator can repay the whole debt in one call and take the bonus on all of it. A deliberate choice (as in Morpho Blue), now documented; a close factor is among the options for the next risk engine.
- **Informational · The one-chunk cap is per call, not per transaction.** A liquidator can loop `liquidate()` in one transaction, and the B-05 branch closes a solvent position with equity below the bonus in one call. By design: the cap bounds each sale against book depth, lenders are repaid in full, and the liquidator bears the extra impact. Not reachable at current caps. The site FAQ implied a guaranteed window between chunks; the wording is corrected. A per-position liquidation cooldown is under consideration for the next risk engine.
- **Low · Keeper sanity checks on its own reports (zkWijaya, NarkoSu).** A report with a zero price, or with an absurd `sigma` or tail buffer, would be signed by the keeper as is. The market already refuses a zero price (`NoPrice`, since v9). *Live since 3 Dec:* the keeper refuses a report with a zero price, `sigma` above 20,000 or a tail above 10,000, and ignores a zero on-chain price as a reference. *Planned:* the same bounds enforced in the oracle's `post()`.
- **Informational · The last step of shrinking an oversized position.** Since v10, `withdrawCollateral` above `maxSizeChunks` is allowed only while the position stays at least 20% above its threshold, so the final withdrawal can need a small repayment first. By design.
- **Invariant and fuzz suite (Conan).** Seven invariants (USDC solvency, collateral backing, debt and share sums, no loan liquidatable at birth, no healthy position liquidated, no liquidator overpaid) with a fuzz regression contract, added as `contracts/test/IsobathInvariants.t.sol`. Passes on v10: 256 runs, 128,000 calls. Conan also proposed the pro-rata impact formula planned for the next risk engine (fix for GHSA-cf6f). Reward 20 USDC.

## How to reproduce

```
cd contracts
forge test -vv            # unit tests and the invariant suite
slither . --filter-paths test
```

The six `test_R0x_*` tests describe each attack. Run against the pre-review contracts, R-02, R-03, R-04, R-05 and R-06 fail: the attack works there.

## Deployment note

The first beta contracts (engine `0x4A3c5663d915CEE19f8865BF8c8cC5A35833d7c9`, market `0xc9d18d7128FFdCDDdc7408e21EB0cf5562Dc9E53`) predate these fixes. The beta loan on them was repaid and every position withdrawn; they hold no funds and are retired.

The fixed contracts, including the Slither items marked above, are deployed and source-verified on Elysium:

- Risk engine v2: `0x2d1a3d19e5C2274492d4E3923A76ECdeb30aF2FC`
- HYPE market v2: `0x750F02eCD5caae25b4eAB9EBeE6C3EBD6d9bA97F` (retired 1 Dec 2026: closed to new money and emptied, replaced by v3)
- HYPE market v3: `0x1Fa048AcC11378acf067CA344B130dA17038dca1` (F-01 and F-02 fixes; retired 2 Dec 2026: closed to new money and emptied, replaced by v4)
- HYPE market v4: `0x941fb8D17345aEbAA4Cf0759b31E330CBBf20170` (B-01..B-04 fixes; retired 2 Dec 2026, replaced by v5)
- HYPE market v5: `0x2A1797FC05889356B0AB12e8A8B8dc5Cf7aF19b2` (B-05 fix; retired 2 Dec 2026, replaced by v6)
- HYPE market v6: `0x042833346cbCfEd5175068537A599B1B930EbD83` (B-06 fix; retired 2 Dec 2026, replaced by v7)
- HYPE market v7: `0xCD823CA5Dfdb087fA0C1bfB305E91a42f358d80f` (B-07 fix; retired 2 Dec 2026, replaced by v8)
- HYPE market v8: `0xF5E09c608Bcb98a6aDb159f7d1685E7D6aE148d1` (B-08 and B-09 fixes; retired 2 Dec 2026, replaced by v9)
- HYPE market v9: `0xB9A2b9B7553619583824724459683DBe7A0F3058` (B-10 fix and v9 hardening; retired 3 Dec 2026, empty, replaced by v10)
- HYPE market v10: `0xD2aD7a1b617cB96BacD85C4A5793B4B2c330c079` (fixes for the 3 Dec reports: tapered underwater bonus with an exact solvency check, `NoDepth` on the solvent branch only, `borrow()` checks the rounded debt, oversized positions can shrink safely; source-verified; retired 3 Dec 2026, empty, replaced by v11)
- Risk engine v3: `0xD4960473DAc4Da033d9A1e34A28D5E9E6ae0ABf4` (LT floor 50%, rounding up in impact and buffer, bonus bound at 10%; replaces engine v2, which v10 and earlier used)
- HYPE market v11: `0x2dd1E7CbCBA584014ac2db2622FFE2BbE8682542` (v10 market code on risk engine v3; source-verified, open to all with caps 10,000 USDC / $15,000 collateral)
