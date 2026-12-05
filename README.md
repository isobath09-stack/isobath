# Isobath — depth-aware credit for Elysium

> **Collateral is worth what the book can absorb.**

Isobath is a risk primitive and an isolated lending market for Elysium. It sets **loan-to-value, liquidation thresholds, borrow caps and liquidation size from live order-book depth** — Hyperliquid's book today, plus Elysium AMM liquidity — instead of fixed per-asset constants. The same depth report is published on-chain so any Elysium protocol can price collateral the same way.

**Status: live on Elysium.** The HYPE lending market is open to everyone with launch caps (200 USDC supplied, $300 collateral), raised gradually. Contracts are source-verified; [internal security review](SECURITY-REVIEW.md) published; [bug bounty](SECURITY.md) open.


---

## 1. The opportunity we chose — and why

Elysium's CEO listed infrastructure he wants built. Isobath implements three of those requests as one coherent product:

| CEO request | How Isobath answers it |
|---|---|
| **Depth-aware lending**: "LTV, borrowing caps and liquidation sizes determined by actual Hyperliquid order book liquidity and Elysium AMM liquidity" | The core: every risk parameter is a function of measured bid depth (Hyperliquid book + Elysium Uniswap v3 for HYPE) |
| **Configurable, low-cost oracles**: custom TWAP, VWAP and depth-weighted pricing with cheap reads | Oracle composer (mid / TWAP / VWAP / depth-weighted, with window and band); report stored once, read by view calls; zero-push via the precompile later |
| **Credit based on Hyperliquid positions** | Underwriting preview from a trader's live HyperCore account, haircut by the depth each position must exit through |

**Why this one, out of the list:**
- **Real demand.** Every lending market on a new chain faces the same failure: listing assets whose liquidations can't be filled. Static LTVs ignore how deep the market actually is, and the problem gets worse during stress, when depth disappears.
- **Feasible now, native later.** It works today from Hyperliquid's public data via keeper-signed reports. Elysium's HyperCore read precompile, documented as exposing orderbooks, prices, positions and *computed aggregates such as depth within ±bps and expected slippage for a size*, turns it fully on-chain without changing the risk engine.
- **Infrastructure, not an app.** The depth report and risk engine are a shared primitive. Other lending markets, perps, PropAMMs and vaults on Elysium can consume them.
- **Overlooked.** Most new-chain lending forks copy Aave parameters. Nobody prices collateral off the live book of the venue the chain is built next to.
- **Revenue.** Interest spread on Isobath markets, a share of liquidation fees, and paid integrations of the risk feed (§6).

**Users:** borrowers posting HYPE/BTC/ETH/SOL on Elysium; lenders supplying USDC; Elysium protocols that need collateral pricing; risk teams; Hyperliquid traders seeking credit.

**Why Elysium should want it:** it makes lending on Elysium safer than lending elsewhere *because* of Elysium's unique access to HyperCore data. It is a flagship use of the read precompile on day one.

## 2. Methodology (`js/risk.js` and `contracts/src/IsobathRiskEngine.sol`)

For a position whose collateral is worth **S**:

```
chunk C       = κ · BidDepth(bonus / 2)                         largest single liquidation the book absorbs inside half the bonus
n(S)          = ceil(S / C)                                     number of chunk-sized liquidations needed
unwind(S)     = horizon + 60 · (n − 1) / refillsPerHour  [min]  time exposed while the position is sold down
impact(S)     = s(min(S, C)) + (n − 1) · ρ · s(C)               temporary impact plus accumulated permanent share ρ
LT(S)         = 1 − bonus − impact(S)                           seized collateral still covers the debt after costs
buffer(S)     = max( z · σ1m · √unwind ,  worst 7-day fall over any unwind-long window )
LTV(S)        = min(maxLtv, LT(S) − buffer(S))
LT used for liquidation = max(LT(S), 50%)                        floor (risk engine v3): a thin book cannot push it to 0; LTV keeps the unfloored LT
collateralCap = C · refillsPerHour · unwindHours
borrowCap     = collateralCap · LTV(collateralCap)
```

Consequences you can see in the app's stress lab:
- **A thinner book means a smaller C, so more chunks and a longer unwind.** That widens the buffer and increases impact, which **lowers the LTV**.
- **Bigger positions get lower LTVs** than small ones on the same asset: the loan limit is *size-aware*.
- **Caps shrink automatically** when depth disappears, instead of waiting for a governance vote.
- **Liquidations are capped at one chunk per call**, so each sale fits what the book can absorb. The exception is an underwater position (collateral worth less than the debt): since market v9 it is closed in full in one call and the remaining debt is written off at once, so the loss is never left hanging (B-10). A solvent position whose equity is below the bonus is also closed in full (B-05). The cap is per call, not per block: a liquidator may make several calls back to back and bears their extra price impact, so borrowers get no guaranteed time between liquidations.

On-chain approximations, logged in [SECURITY-REVIEW.md](SECURITY-REVIEW.md) and planned to be made exact in the next risk engine: the contract takes the average impact inside a band walk as worst/2 (exact only for uniform depth; `js/risk.js` walks the bands), and scales the hourly worst fall by √(unwind/60) for the tail term (`js/risk.js` uses the worst fall over the unwind window itself).

Defaults (governance-set per market): bonus 500 bps, horizon 30 min, z = 2.33, κ = 25%, 4 refills/h, 4 unwind hours, ρ = 0.5, max LTV 80% (ceiling while depth reports come from the keeper lane rather than the precompile).

## 3. What is live and what is waiting

| Component | Status |
|---|---|
| Hyperliquid order books (two resolutions merged: full precision + 3 significant figures), candles (1m, 5m), mark/oracle/funding/OI | **Live**, public info API, read from the browser |
| Elysium AMM depth for HYPE (deepest WHYPE/USDC Uniswap v3 pool) | **Live** over Elysium RPC; *in-range estimate* from active liquidity |
| Depth curves, impact, TWAP/VWAP/depth-weighted price, σ, tail, LTV/LT/caps | **Live computation** on real data |
| Credit underwriting from `clearinghouseState` | **Live read**; output is an attestation, not an enforceable loan |
| Supply / borrow / repay / withdraw | **On-chain only** (`js/chain.js`): real wallet balances and real signed transactions against `IsobathMarket`. **Live** on the HYPE market v12 (risk engine v4) — nothing is simulated |
| Contracts (`contracts/src`) | Compiled with Foundry (solc 0.8.24), **58/58 tests passing** plus an invariant suite. **KeeperDepthSource** is deployed and source-verified on Elysium at `0x6fa690FAff6901CD047BACA961ccf81423a0895f`, updated 24/7 by the server keeper (`keeper/run.mjs`). Risk engine v5 (`0x79e99194f67048f0f8c0aa4b3491edfc6467c2b3`) and HYPE market v13 (`0x8117e48975edc3a2ca72dfc8b176bde4d7af8d12`) are **deployed, verified and open to everyone with low launch caps**, with every fix in [SECURITY-REVIEW.md](SECURITY-REVIEW.md). Market v12 stays open for repay and withdraw only |
| On-chain HyperCore reads | **Waiting**: Elysium read precompile (ArbOS upgrade ~4 weeks after mainnet). Adapter: `PrecompileDepthSource.sol` (reverts until the address/ABI are public) |
| HyperCore execution (e.g. hedged liquidations) | **Waiting**: ElysiumCoreWriter + keeper lane, same upgrade. Not atomic with Elysium state — designed as asynchronous intents |

If the Hyperliquid API can't be reached, a banner says so and numbers stay at their last live values. There is no demo or synthetic data anywhere in the app.

## 4. Architecture

```
dev.html, css/app.css, js/*.js     ES modules (development)
index.html                          single-file build (tools/build.py) — runs from file://, any static host, or a preview
js/config.js    chain + Hyperliquid endpoints, assets, risk defaults, deployment addresses (null until deployed)
js/hl.js        Hyperliquid info adapter: metaAndAssetCtxs, l2Book, candleSnapshot, clearinghouseState
js/amm.js       Elysium Uniswap v3 depth adapter (eth_call over JSON-RPC)
js/depth.js     book merge, depth within ±bps, sell impact, depth-weighted price, curves
js/oracle.js    TWAP, VWAP, σ1m, worst-fall tail, DepthReport builder
js/risk.js      risk engine (client mirror of IsobathRiskEngine.sol)
js/store.js     polling, recompute
js/chain.js     Elysium wallet balances, Isobath positions, signed transactions (approve → supply/deposit/borrow/repay/withdraw)
js/credit.js    Hyperliquid-account underwriting
js/charts.js    canvas charts: Sounding, impact & LTV by size
js/app.js       views and interactions
contracts/src   IDepthSource, KeeperDepthSource (EIP-712), PrecompileDepthSource (adapter), IsobathRiskEngine, IsobathMarket
```

**Why no framework build?** The brief suggested Next.js, wagmi and Recharts. This environment could not install packages, so the app is dependency-free ES modules with custom canvas charts. The module boundaries (data adapters / risk / ledger / views) map one-to-one onto a Next.js + wagmi app when you port it. `js/chain.js` is the seam where a wagmi-backed client would plug in.

## 5. Run and deploy

- **Local:** open `index.html` in Chrome. Live data loads directly from Hyperliquid's public API.
- **Static hosting:** upload the folder to GitHub Pages / Cloudflare Pages / Netlify. `index.html` is self-contained.
- **After editing sources:** `python3 tools/build.py` regenerates `index.html`.
- **Contracts:** Foundry. `forge build`; deploy `KeeperDepthSource(governance, maxAge=120, maxJump=1500)`, `IsobathRiskEngine(governance, source)`, then `setParams` per market, then one `IsobathMarket(collateral, USDC 0xb47c…0B65, engine, marketId)` per asset. Put the addresses in `js/config.js → DEPLOYMENTS`. **Finish the internal security review before any outside funds.**
- **Keeper:** a small service running `js/oracle.js → report()` server-side, signing with EIP-712 (domain "Isobath KeeperDepthSource", version "1", chain 99901) and calling `post()`.

### Opening the lending desk after deployment
Set the deployed addresses in `js/config.js`, rebuild with `python3 tools/build.py`, and publish:
```js
export const DEPLOYMENTS = { riskEngine: '0x…', keeperDepthSource: '0x…',
  markets: { HYPE: { market: '0x…', collateral: ELYSIUM.WHYPE, collateralSymbol: 'WHYPE' } } };
```
Only list a collateral token whose Elysium address you have verified. BTC, ETH and SOL markets need their bridged token addresses on Elysium first.

### Rehearsal on a local copy of Elysium (test funds)
1. Terminal tab 1: `anvil --fork-url https://rpc.elysium.kinetiq.xyz` (keep it open).
2. Terminal tab 2: `bash rehearsal/deploy.sh` — deploys oracle, risk engine and the HYPE market, wraps 200 test HYPE into WHYPE, moves test USDC from the fork's WHYPE/USDC pool (impersonation, local only), supplies half as the first lender, and writes `rehearsal.js`.
3. Open `index.html`: a banner marks the rehearsal; the in-page keeper signs a live Hyperliquid report every 20 s with Anvil's public test key #1; "Connect wallet" uses Anvil test account #2.
4. `bash rehearsal/stop.sh` removes `rehearsal.js` and returns the site to the real chain.

### Live oracle on Elysium (real chain)
`bash mainnet/deploy-oracle.sh` deploys KeeperDepthSource from the Foundry keystore `isobath-gov` (governance) with `maxAge` 900 s
(15 minutes) and a 20% price-jump breaker, creates a separate gas-only keeper wallet (key in `keeper.local.js`, never publish it),
authorises and funds it, and writes `oracle.mainnet.js`.
The live keeper is the server process `keeper/run.mjs` (hosted on Railway): it posts when HYPE moves more than 0.5% from the
on-chain report or the report is 5 minutes old. The browser keeper is retired since 3 Dec 2026; never run the keeper in a tab.
If the keeper is off for long and HYPE moves more than 20%, the circuit breaker rejects the next report and the keeper walks the
price in steps of up to 19%.

## 6. Business model

1. **Reserve factor** on interest in Isobath markets.
2. **Liquidation fee share**: a slice of the bonus goes to the protocol.
3. **Risk-feed integrations**: other Elysium protocols read `IsobathRiskEngine.quote()` and the depth reports; integrators pay for a market listing or a dedicated feed. Once the precompile is live, reads stay free of per-read gas cost. Integrators pay for the methodology, calibration and liability, not for the data.

## 7. $ISOB token

**Official contract (Elysium, chain 99901):** `0xADaab8e4C0048D230Dd67C9db920f23c7BF8EB43`

| | |
|---|---|
| Launched on | [Montra](https://montramarkets.xyz) |
| Supply | 1,000,000,000 ISOB |
| Dev supply | 40,786,204 ISOB (4.08%) burned to `0x…dEaD`: [burn tx](https://elysium.kinetiq.xyz/tx/0xd9482ee4f06be93b10cc8f56e93ba352f0d5a03866746f6b405cbddec197f7de) |
| Liquidity | One Montra pool, launch liquidity locked for good |
| Contract | Plain ERC-20 created by Montra: no owner, no mint, no tax |
| Chart | [DEX Screener](https://dexscreener.com/elysium/0xe4ede7726d4a0c3e5ccbd3e7350e0e7144345487dfc5db4f62a7b6a85a105d9a) |

This is the only official $ISOB. Any other token called ISOB, including the earlier Ascend token, is not supported. The lending protocol works without the token.

### Possible protocol uses (design note, not live)

The uses below are a design note. None of them is live today.

The product works without a token. A token is justified for three jobs:
- **Bonded keepers.** Report signers stake the token. A report that a later precompile reading (or a challenge window) proves wrong gets slashed. This is what makes the keeper phase trust-minimised.
- **Risk governance within bounds.** Holders would vote κ, bonus, refill rate and max LTV *inside hard-coded ranges* (today the engine bounds max LTV and κ only; a bonus bound and a timelock are planned). The formulas themselves are not votable.
- **Backstop.** Optional staking into a first-loss module that covers bad debt, in exchange for a share of reserve-factor revenue. Staked tokens can be slashed. There is **no promised yield**.

Liquidity incentives, if any, should be time-boxed and paid from revenue, not inflation.

## 8. Roadmap

1. ✅ **Live risk analytics:** depth, LTV, caps and stress lab from real Hyperliquid data.
2. ✅ **Contracts written and tested:** oracle, risk engine and market; 24/24 tests; full rehearsal on a fork of Elysium.
3. ✅ **Depth oracle live on Elysium:** keeper-signed HYPE reports on-chain.
4. ✅ **Open source and verified:** code on GitHub, all contracts source-verified on the Elysium explorer.
5. ✅ **Always-on keeper:** runs on a server around the clock.
6. ✅ **Private beta live:** engine and HYPE market deployed; first on-chain loan with the founder's own funds (caps: 50 USDC supplied, $100 collateral).
7. ✅ **Internal security review:** line-by-line self-review, Slither analysis and attack tests; 6 issues fixed ([SECURITY-REVIEW.md](SECURITY-REVIEW.md)); fixed contracts redeployed; bug bounty live ([SECURITY.md](SECURITY.md)).
8. ✅ **Public launch:** deposits open to everyone with launch caps of 200 USDC supplied and $300 of collateral.
9. ⏳ **Raise caps gradually (now):** higher limits as the market runs without incidents.
10. **HyperCore precompile:** implement `PrecompileDepthSource._read`, then switch with `engine.setSource()`; the keeper is retired.

Later: hedged liquidations routed to HyperCore via ElysiumCoreWriter intents; credit attestations as LTV boosts.

See `TRACEABILITY.md` for the feature-by-feature mapping to the CEO's requests.

*Not financial advice. Private beta, not externally audited.*
