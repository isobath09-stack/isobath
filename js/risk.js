// Isobath risk engine (client mirror of contracts/src/IsobathRiskEngine.sol).
//
// Size-aware, depth-aware loan limits. For a position whose collateral is worth S:
//   chunk C       = κ · BidDepth(bonus/2)                largest single liquidation the book absorbs inside half the bonus
//   chunks n(S)   = ceil(S / C)                          liquidations needed; the book refills R times an hour
//   unwind(S)     = horizon + 60 · (n − 1) / R  minutes  time the protocol is exposed while it sells the position down
//   impact(S)     = s(min(S,C)) + (n − 1) · ρ · s(C)       each chunk's temporary impact plus the permanent share ρ that accumulates
//   LT(S)         = 1 − bonus − impact(S)                 at LT, seized collateral still covers debt after costs
//   buffer(S)     = max(z · σ1m · √unwind, worst 7-day fall over any unwind-long window)   Gaussian + empirical tail
//   LTV(S)        = min(maxLtv, LT(S) − buffer(S))
//   collateralCap = C · R · unwindHours                  collateral the market can liquidate in stress
// Thinner book ⇒ smaller C ⇒ more chunks for the same position ⇒ longer unwind ⇒ lower LTV. Small positions keep high LTV.
import { RISK, BANDS } from './config.js';
import { midOf, sellImpact, totalBidDepth, depthWithin, spreadBps } from './depth.js';
import { sigma1m, worstDrop } from './oracle.js';

export const REF_SIZES = [1e5, 1e6, 1e7];

export function computeRisk(book, candles, cfg = RISK, stress = { depth: 1, vol: 1 }, refSize = 1e5, c5 = []) {
  const mid = midOf(book);
  if (!mid) return null;
  const b = stress.depth === 1 ? book : scaleBook(book, stress.depth);
  const sigma = (sigma1m(candles) ?? 0.0015) * stress.vol;
  const bonus = cfg.bonusBps / 1e4;
  const half = totalBidDepth(b, cfg.bonusBps / 2, mid);
  const chunk = Math.max(1, cfg.kappa * half.usd);
  // Bounty report (agiex, JS-01, 10 Dec): a sale the book cannot fill completely counts as 100% impact, never as the
  // average of the part that did fill.
  const impactOf = usd => { const r = sellImpact(b, usd, mid); return r.complete ? r.avgBps / 1e4 : 1; };
  const sC = impactOf(chunk);
  const tailCache = new Map();

  function at(S) {
    const n = Math.max(1, Math.ceil(S / chunk));
    const unwindMin = cfg.horizonMin + 60 * (n - 1) / cfg.refillsPerHour;
    const s = S <= chunk ? impactOf(S) : sC + (n - 1) * (cfg.permanent ?? 0.5) * sC;
    const lt = Math.max(0, 1 - bonus - s);
    const gauss = cfg.z * sigma * Math.sqrt(unwindMin);
    const key = Math.round(unwindMin / 5);
    const tail = c5.length ? (tailCache.get(key) ?? tailCache.set(key, worstDrop(c5, unwindMin)).get(key)) * stress.vol : 0;
    const buffer = Math.max(gauss, tail);
    const ltv = Math.max(0, Math.min(cfg.maxLtv, lt - buffer));
    return { size: S, n, unwindMin, impact: s, lt, buffer, tail: buffer > gauss, ltv };
  }
  const ref = at(refSize);
  // Largest position that still gets the protocol maximum LTV (log-bisection; LTV falls monotonically with size).
  let fullUpTo = 0;
  if (at(1e3).ltv >= cfg.maxLtv - 1e-9) {
    let lo = 1e3, hi = 1e11;
    if (at(hi).ltv >= cfg.maxLtv - 1e-9) fullUpTo = hi;
    else { for (let i = 0; i < 40; i++) { const m = Math.sqrt(lo * hi); if (at(m).ltv >= cfg.maxLtv - 1e-9) lo = m; else hi = m; } fullUpTo = lo; }
  }
  const hourly = chunk * cfg.refillsPerHour, collateralCap = hourly * cfg.unwindHours;
  return {
    mid, sigma, bonus, chunk, impactBps: sC * 1e4, at, ref, refSize,
    lt: ref.lt, ltv: ref.ltv, hourly, collateralCap, fullUpTo: Math.min(fullUpTo, collateralCap), fullAtCap: fullUpTo >= collateralCap, borrowCap: collateralCap * at(collateralCap).ltv,
    spreadBps: spreadBps(book), halfDepth: half, partial: half.partial,
    bands: BANDS.map(bps => ({ bps, ...totalBidDepth(b, bps, mid), ask: depthWithin(b, 'ask', bps, mid).usd })),
    curve: Array.from({ length: 41 }, (_, i) => at(1e4 * (collateralCap / 1e4) ** (i / 40) || 1e4)),
    waterfall: [
      { label: 'Collateral value', v: 1 },
      { label: 'Liquidation bonus', v: -bonus },
      { label: 'Price impact of liquidating', v: -ref.impact },
      { label: `Volatility over ${Math.round(ref.unwindMin)}m unwind (${cfg.z}σ)`, v: -(ref.lt - ref.ltv) },
    ],
    grade: ref.ltv >= 0.75 ? 'Deep' : ref.ltv >= 0.6 ? 'Moderate' : ref.ltv >= 0.4 ? 'Thin' : 'Illiquid',
  };
}

export function scaleBook(b, k) {
  const sc = lv => lv.map(l => ({ ...l, sz: l.sz * k }));
  return { ...b, bids: sc(b.bids), asks: sc(b.asks), ammFn: b.ammFn ? (bps => b.ammFn(bps) * k) : null };
}

// Health factor of a position: collateral value at its size-specific LT over debt.
export const health = (collUnits, price, debt, r) => (debt > 0 ? collUnits * price * r.at(collUnits * price).lt / debt : Infinity);
export const liqPrice = (collUnits, debt, r, price) => { if (!(collUnits > 0) || !debt) return null; const lt = r.at(collUnits * price).lt; return lt > 0 ? debt / (collUnits * lt) : null; };
