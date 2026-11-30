# Traceability — Isobath features → Elysium CEO requests

**Primary request implemented:** *Depth-aware lending* (CEO opportunity #3).
**Also implemented:** *Configurable, low-cost oracles* (#5) and *Credit based on Hyperliquid positions* (#4, read-only preview).
**Not attempted:** PropAMMs, 0DTE/HIP-4, options orderbook, tokenized funding/perps, RWA hooks, basis vaults. They are out of scope by choice, to keep one product deep.

| # | CEO requirement (verbatim intent) | Isobath feature | Code | Real / not deployed / pending |
|---|---|---|---|---|
| 3a | LTV determined by actual Hyperliquid order-book liquidity | Size-aware LTV(S) from bid depth, chunk count, unwind time, impact | `js/risk.js` `computeRisk().at()`; `IsobathRiskEngine.quote()` | Real data, real computation |
| 3b | Borrowing caps determined by liquidity | `collateralCap = C · refills · unwindHours`, `borrowCap = cap · LTV(cap)`; enforced at deposit/borrow | `risk.js`; `IsobathMarket.deposit/borrow` | Computation real; enforced by the contract once deployed |
| 3c | Liquidation sizes determined by liquidity | Max liquidation = one chunk `C = κ · depth(bonus/2)` per call | `IsobathMarket.liquidate()` | Contract written; not deployed |
| 3d | …and Elysium AMM liquidity | HYPE bid depth = Hyperliquid book + Elysium WHYPE/USDC v3 in-range depth | `js/amm.js`; `DepthReport.bidDepthUsdE6` (venue-aggregated) | Real (in-range estimate) |
| 5a | Custom TWAP | 1-minute candle TWAP, configurable window | `js/oracle.js twap()` | Real |
| 5b | VWAP | Typical-price VWAP, configurable window | `oracle.js vwap()` | Real |
| 5c | Depth-weighted pricing | Notional-weighted book price within ±band with distance decay | `depth.js dwp()` | Real |
| 5d | Extremely inexpensive reads | Report stored once by keeper, consumed by `view` calls; precompile path has no push cost | `KeeperDepthSource.latest()`; `PrecompileDepthSource` | Contract written; precompile pending |
| 4a | Read a trader's Hyperliquid balances and positions | `clearinghouseState` read: account value, positions, leverage, liquidation prices | `js/credit.js`, `js/hl.js account()` | Real read |
| 4b | Underwrite credit | Limit = equity × 50% × leverage factor × exit-liquidity factor (× 0.5 near liquidation) | `credit.js underwrite()` | Real computation; **attestation only** — not enforceable on-chain (see below) |
| HL | Hyperliquid market data integration | Books, candles, mark/oracle, funding, OI | `js/hl.js` | Real |
| HL | Hedging/execution on Hyperliquid | Planned: liquidation chunks routed as HyperCore intents | roadmap | Pending ElysiumCoreWriter + keeper lane; not atomic |

## Technical limits stated, not hidden

- **Reading HyperCore from an Elysium contract** requires the read precompile, documented as arriving in an ArbOS upgrade about four weeks after mainnet, with sequencer-attested (not proven) data. Until then, depth reaches contracts through keeper-signed EIP-712 reports.
- **Executing on HyperCore from Elysium** (ElysiumCoreWriter + keeper lane) ships in the same upgrade. It is **not atomic** with Elysium state. Any hedging design must tolerate partial outcomes and use result callbacks.
- **Credit from HyperCore positions cannot be enforced** by an Elysium contract: it can read, but not seize, HyperCore margin, and the user can revoke agents at will. Isobath therefore treats it as an attestation. It can support LTV boosts on Elysium-collateralised loans, not unsecured lending.
- Hyperliquid's `l2Book` returns at most 20 levels per side. Isobath merges a full-precision book with a 3-significant-figure aggregated book to reach the outer bands, and flags depth as a lower bound when data runs out.
