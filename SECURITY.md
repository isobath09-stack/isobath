# Security policy and bug bounty

Isobath is a guarded beta and **not externally audited**. If you find a bug, please report it privately. Valid reports are paid.

## How to report

Use GitHub's private reporting: **[Report a vulnerability](https://github.com/isobath09-stack/isobath/security/advisories/new)**. Only the Isobath team sees the report. You can stay anonymous.

If GitHub says you have reached the limit for creating advisories, send the report as a **direct message to Isobath on X**, as plain text. Please do not send files, links (Google Docs, Drive, gists) or code to run: paste the function, the steps and the impact into the message. Never post vulnerability details publicly, including in GitHub issues.

**Before you write, check [Known issues](#known-issues) below.** Reports on those topics are duplicates and are not paid.

Include:
- the contract and function;
- what an attacker gains, or what breaks;
- a **proof of concept as a Foundry test** that runs against `contracts/` (see `contracts/test/Isobath.t.sol` for the setup).

Do not test against the live contracts with real funds, and do not disclose the issue publicly until it is fixed or 30 days have passed since your report, whichever comes first.

## Rewards

| Severity | Example | Reward |
|---|---|---|
| Critical | Theft of supplied USDC or deposited collateral; permanent freezing of funds; liquidating a healthy position | up to **200 USDC** |
| Medium | Temporary freezing of funds; accounting error that shifts value between users; a check that can be bypassed without direct loss | up to **50 USDC** |
| Low | Incorrect behaviour with no funds at risk | Credit in the report |

- The total program budget is **300 USDC**. Rewards are paid in USDC on Elysium or HyperEVM, to an address you choose.
- One reward per root cause. If two people report the same issue, the first complete report is paid.
- A report needs a working proof of concept to be rated Critical or Medium.
- The final rating is decided by the Isobath team, using the table above. We reply within 7 days.

## Scope

On Elysium (chain 99901), source-verified:

| Contract | Address |
|---|---|
| IsobathMarket v13 (HYPE) | `0x8117e48975edc3a2ca72dfc8b176bde4d7af8d12` |
| IsobathRiskEngine v5 | `0x79e99194f67048f0f8c0aa4b3491edfc6467c2b3` |
| KeeperDepthSource (oracle) | `0x6fa690FAff6901CD047BACA961ccf81423a0895f` |

## Known issues

These are already reported, analysed and logged in [SECURITY-REVIEW.md](SECURITY-REVIEW.md). New reports on them are duplicates, including variants with different numbers, and are not paid.

| Topic | Status |
|---|---|
| Liquidation bonus cliff at collateral value == debt: just below 100%, the liquidator's bonus is funded by the shortfall (R-03 design), including the floor/ceil rounding of the solvent/underwater check and self-liquidation of a barely-underwater position | Fixed in market v10: the underwater bonus tapers to zero with the shortfall, and the split uses an exact comparison |
| A lender withdraws before an underwater position is liquidated, at a share price that still counts the debt | By design of pooled lending (as in Aave and Compound). v9 removes the window during the liquidation itself (B-10) |
| Thin, dust, near-zero or non-cumulative depth reports: tiny chunks, LT saturating to 0, `NoDepth` only on chunk == 0, the `NoDepth` check running before the underwater branch | Needs a keeper or feed fault (trusted keeper). The keeper refuses books under $10,000 within 200 bps (live since 3 Dec); `NoDepth` applies to the solvent branch only since market v10; since risk engine v3 (3 Dec) the liquidation threshold never drops below 50% |
| Stale price inside `maxAge`, keeper latency, a front-run of a pending report, the stepped price walk after a move over 20%, `hcTime` not validated | Keeper-lane assumption (R-07). Since 3 Dec: heartbeat 5 minutes and `maxAge` 15 minutes (live); an atomic price walk is planned |
| A price walked toward zero, or any price, through keeper-signed reports | Needs the keeper key (out of scope) |
| The keeper signing the EIP-712 digest returned by its RPC instead of computing it, and the price walk not starting once the oracle is already stale | Known (Low, credited 3 Dec, playerofficial19). Fixed in the keeper on 3 Dec: the digest is computed locally and cross-checked, and the walk starts only from the keeper's own last confirmed report (the unverified stale-start read was removed after a report by Freeday). After a restart during a move over 20%, governance runs R-07 |
| The corrected keeper uploaded to the repository root instead of `keeper/`, so the running keeper did not match the documented fix | Known (Informational, credited 3 Dec, @Diabbolo_). Fixed at 22:33: `keeper/run.mjs` is the corrected file and the keeper was redeployed |
| Keeper depth window resetting on restart, the keeper refusing reports with any empty band, no repay on behalf of another address | Known (Informational, credited 3 Dec, Freeday). Accepted for now; repay on behalf is planned for the next market |
| `quote()` returning before the 50% LT floor when the chunk is zero (threshold reads 0, withdrawals wait for a valid report) | Known (Informational, credited 3 Dec, RoadtoRich). Needs a zero-depth report the keeper never signs; no funds can be taken (`NoDepth`). The floor applies on that path in the next engine |
| Governance or owner actions: unbounded `bonusBps`, parameter changes applied to open positions, `setOwner` and the allow-list | Needs the governance key (out of scope). A bonus bound and a timelock are planned |
| Splitting one position across many addresses to get the small-position LTV | Known limit of per-position pricing (R-09); the market-wide caps bound the total |
| Interest compounds at every accrual, so the effective APY depends on how often the market is touched | Standard per-accrual compounding (as in Compound and Aave) |
| A very large position (above `maxSizeChunks`) unable to withdraw any collateral while debt is open, even at high health | Known (Low, credited 5 Dec, Radenlingga). Unreachable at the $15K collateral cap; repay always works. Fix planned before any cap increase |
| A depth drop making a loan liquidatable at an unchanged price (the threshold follows what the book can absorb; the borrow buffer covers price moves, not depth) | By design: collateral is worth what the book can absorb. Thin reports are covered by the keeper items above |
| Linear interpolation of depth inside a band (`depthAt`, `impactBps`): depth at the far edge of a band counted as if closer to mid | Known (Low, credited 3 Dec). Live since 3 Dec: the keeper caps the 500 bps band so interpolation never exceeds the real depth at the chunk point; step depth planned for the next risk engine |
| The 50% LT floor applying to the oversized-position withdrawal check | Known (Low, credited 3 Dec). Fixed in market v12 / engine v4: withdrawals use the unfloored threshold |
| Remaining floors in `unwindMin`, the tail radicand or the square root overstating LTV by a few bps | Known (Informational). Fixed in engine v4: all three round up |
| LT falling when depth is added at a fixed size (thin book, several chunks) | Known (Low, credited 3 Dec). Needs a book far thinner than live; fix planned for the next engine |
| Perp–spot basis: WHYPE valued from the HYPE perp book | Known (Low, credited 3 Dec). The keeper refuses reports more than 2% from Hyperliquid's oraclePx |
| Tokens transferred directly to the market cannot be recovered | By design (R-02, B-03): the market ignores its own balance and has no sweep |
| Borrowing the last liquidity to lift the rate and push a near-threshold borrower into liquidation | Known (Low, credited 3 Dec). Documented rate-curve behaviour; a softer post-kink slope is under consideration |
| A whole book smaller than the position not reflected in `quote()` (impact extrapolated from one chunk) | Known (Low, credited 3 Dec). Fixed in engine v4: impact is at least the direct impact of the full size |
| Engine v4's full-size impact jumps to 100% when the position exceeds the 500 bps book by one unit, so the liquidation threshold has a cliff in reported depth (a borrower above 50% LTV can become liquidatable with no change to the position) | Known (Low, credited 3 Dec, Revly Rotty, @Imyuunn34). Needs the 500 bps book to shrink to about the position size (live: millions against a $15,000 cap). Fix planned for the next engine: only the unfillable remainder is priced at 100% |
| `totalDebt`, `totalAssets` and the rate view not including pending interest | Known (Informational). Display only; market v12 adds `totalDebtCurrent()` and `totalAssetsCurrent()` |
| Elysium AMM depth extrapolated beyond the active tick range (a narrow LP position inflating the outer bands) | Known (Low, credited 3 Dec). Fixed in the keeper on 3 Dec: AMM depth is capped at the USDC the pool actually holds |
| The keeper's price follows the Hyperliquid book mid, which a large buyer can walk | Known (Low, credited 3 Dec). Live since 3 Dec: no report is posted when the book price is more than 2% from Hyperliquid's oracle price |
| Spoofed or briefly inflated depth captured in an honest keeper snapshot (no ceiling, no bound on how fast depth rises) | Known (Low, credited 3 Dec). Live since 3 Dec: the keeper posts the minimum depth over a rolling 30-minute window |
| A top-up deposit while the market is closed, or one past the collateral caps | Intentional since v8 (B-07, B-08): every deposit is subject to the caps and the allow-list; `repay()` is always open |
| The one-chunk cap applies per call, not per transaction or block: several chunks in one transaction, or a full close through the B-05 branch, with no time for the borrower to react | By design: the cap keeps each sale inside the book's depth, and the liquidator bears the extra impact of back-to-back calls. Not reachable at current caps (one chunk is far above the collateral cap). A per-position liquidation cooldown is under consideration for the next risk engine |
| Rounding dust: `totalDebt` vs the sum of debts, a 1 micro-USDC loan opening below 100%, repays or liquidations of 1–2 raw units, LTV off by a few bps | Dust only, credited as Low or Informational. Repays and partial liquidations that remove no debt revert since v9; since v10 `borrow()` checks the rounded-up debt it records |
| `withdrawCollateral` blocked while a position is above `maxSizeChunks` and still in debt | Fixed in market v10: a withdrawal is allowed while the position stays at least 20% above its liquidation threshold. Known (Low, credited 3 Dec, thisALL): under the live parameters the exception cannot fire after engine v4, because an oversized position always exceeds the 500 bps book and its unfloored threshold reads 0. Repaying in full always works; fix planned for the next engine |
| The model's approximations: the tail buffer scaled by √(unwind/60), the average impact taken as worst/2, the chunk-boundary LT step (GHSA-cf6f), LT around 95% against a 20% price step (gap risk) | Logged; fixes planned for the next risk engine |

## Out of scope

- Everything already listed in [SECURITY-REVIEW.md](SECURITY-REVIEW.md), including R-07 (oracle circuit breaker) and R-08 (single admin and keeper keys).
- Attacks that need the owner, governance or keeper private key, or a malicious keeper.
- The retired contracts (markets v1 to v12, risk engines v1 to v4; market v12 stays open for repay and withdraw only), the website, the keeper server, and third parties (Hyperliquid, Elysium, USDC, wallets).
- Gas optimisations, code style, and Slither results already triaged in the review.
- Denial of service by spamming the network, phishing and social engineering.

## Fine print

Isobath may change or end this program at any time; reports submitted before a change keep the terms they were submitted under. Rewards can only be paid where the law allows it. Testing that follows these rules is welcome, and we will not take action against researchers who act in good faith.
