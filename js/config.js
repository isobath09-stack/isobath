// Isobath configuration. Every external parameter here is sourced; nothing is invented.
//  Elysium: elysium.kinetiq.xyz/docs (connecting-to-elysium, contract-addresses)
//  Uniswap v3 on Elysium: developers.uniswap.org (v3 Elysium deployments)
//  Hyperliquid info API: POST https://api.hyperliquid.xyz/info (l2Book returns at most 20 levels per side)

export const ELYSIUM = {
  chainId: 99901, hex: '0x1863d', name: 'Elysium', rpc: 'https://rpc.elysium.kinetiq.xyz',
  explorer: 'https://elysium.kinetiq.xyz/explorer',
  WHYPE: '0xba876237b0f021a6c6d852d6c26e107997cc5e81',
  USDC: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65',
  MULTICALL3: '0xca11bde05977b3631167028862be2a173976ca11',
  V3_FACTORY: '0x1707327f626496a7b5b3872e7e4d2879df7d7a9f',
};

// Depth clock service (read-only, separate Railway service). Empty = the liquidity history features stay hidden.
export const CLOCK_URL = 'https://isobath-production.up.railway.app';
export const HL = { info: 'https://api.hyperliquid.xyz/info', app: 'https://app.hyperliquid.xyz' };

// Markets Isobath prices. `coin` is the Hyperliquid perp name. HYPE also reads Elysium AMM depth.
export const ASSETS = [
  { coin: 'BTC', name: 'Bitcoin' },
  { coin: 'ETH', name: 'Ether' },
  { coin: 'HYPE', name: 'Hyperliquid', elysium: true },
  { coin: 'SOL', name: 'Solana' },
];

// Risk methodology defaults (governance-set in the contracts; editable in the app's stress lab).
export const RISK = {
  bonusBps: 500,        // liquidation bonus paid to liquidators
  horizonMin: 30,       // time a position may stay unliquidated in stress (keeper reaction + execution)
  z: 2.33,              // one-sided 99% quantile for the volatility buffer
  kappa: 0.25,          // share of in-band bid depth one liquidation may consume
  refillsPerHour: 4,    // assumed book replenishment rate (conservative; calibrate from history)
  unwindHours: 4,       // hours of liquidation capacity the collateral cap may represent
  maxLtv: 0.80,         // ceiling while prices arrive via the keeper lane (not atomic); revisit when the precompile is live
  permanent: 0.5,       // share of each chunk's impact that does not recover before the next chunk
};

// REHEARSAL: rehearsal/deploy.sh writes rehearsal.js next to index.html. When present, the app talks to the LOCAL
// Elysium copy (Anvil fork, test funds) instead of the real chain, and says so in a banner on every page.
export const REHEARSAL = (typeof window !== 'undefined' && window.ISOBATH_REHEARSAL) || null;
// LIVE ORACLE: mainnet/deploy-oracle.sh writes oracle.mainnet.js (public addresses) and keeper.local.js (the keeper's
// small gas-only key; never share or publish this file). When both exist, this browser tab runs the keeper on Elysium.
export const LIVE_ORACLE = (typeof window !== 'undefined' && window.ISOBATH_ORACLE) || null;
export const KEEPER_LOCAL = (typeof window !== 'undefined' && window.ISOBATH_KEEPER) || null;
if (REHEARSAL) { ELYSIUM.rpc = REHEARSAL.rpc; if (REHEARSAL.usdc) ELYSIUM.USDC = REHEARSAL.usdc; }  // rehearsal uses a test USDC

// Isobath contracts deployed on Elysium (the lending desk uses these addresses).
// markets: { HYPE: { market: '0x…', collateral: ELYSIUM.WHYPE, collateralSymbol: 'WHYPE' }, … }
export const DEPLOYMENTS = REHEARSAL
  ? { riskEngine: REHEARSAL.engine, keeperDepthSource: REHEARSAL.source, markets: { HYPE: { market: REHEARSAL.market, collateral: ELYSIUM.WHYPE, collateralSymbol: 'WHYPE' } } }
  : { riskEngine: '0xD4960473DAc4Da033d9A1e34A28D5E9E6ae0ABf4', keeperDepthSource: '0x6fa690FAff6901CD047BACA961ccf81423a0895f',
      markets: { HYPE: { market: '0x2dd1E7CbCBA584014ac2db2622FFE2BbE8682542', collateral: ELYSIUM.WHYPE, collateralSymbol: 'WHYPE', beta: true } } };   // v11 = v10 market code on risk engine v3 (LT floor, conservative rounding, bonus bound), open with caps 10,000 USDC / $15,000

export const BANDS = [10, 25, 50, 100, 200, 500];   // bps bands drawn as isobaths
