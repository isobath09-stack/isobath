// Configurable oracle methods computed from Hyperliquid data: TWAP, VWAP, depth-weighted price, realized volatility.
import { dwp, midOf } from './depth.js';

export function twap(candles, windowMin) {
  const c = candles.slice(-windowMin);
  return c.length ? c.reduce((s, x) => s + (x.o + x.c) / 2, 0) / c.length : null;
}
export function vwap(candles, windowMin) {
  const c = candles.slice(-windowMin);
  let pv = 0, v = 0;
  for (const x of c) { pv += (x.h + x.l + x.c) / 3 * x.v; v += x.v; }
  return v ? pv / v : twap(candles, windowMin);
}
// Standard deviation of 1-minute log returns (per-minute sigma).
export function sigma1m(candles, windowMin = 1440) {
  const c = candles.slice(-windowMin);
  const r = [];
  for (let i = 1; i < c.length; i++) if (c[i - 1].c > 0 && c[i].c > 0) r.push(Math.log(c[i].c / c[i - 1].c));
  if (r.length < 10) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
}

export const METHODS = {
  mid: { label: 'Mid', describe: 'Midpoint of best bid and ask.' },
  twap: { label: 'TWAP', describe: 'Time-weighted average of 1-minute candles over the window.' },
  vwap: { label: 'VWAP', describe: 'Volume-weighted typical price over the window.' },
  dwp: { label: 'Depth-weighted', describe: 'Book prices within the band, weighted by resting notional with linear distance decay.' },
};

export function compute(method, { book, candles }, cfg) {
  const mid = midOf(book);
  if (method === 'twap') return twap(candles, cfg.windowMin);
  if (method === 'vwap') return vwap(candles, cfg.windowMin);
  if (method === 'dwp') return dwp(book, cfg.bandBps, mid);
  return mid;
}

// The report a keeper signs today and the precompile adapter will produce later — same shape as DepthReport in IDepthSource.sol.
export function report(coin, { book, candles, c5 = [] }, risk, cfg) {
  const price = compute(cfg.method, { book, candles }, cfg);
  // Bounty report (7 Dec): missing data must never become a signed zero price. Fail closed here, not only in the keepers.
  if (price == null || !Number.isFinite(price) || price <= 0) throw new Error(`${coin}: no valid ${cfg.method} price (missing candles or empty book): report not built`);
  return {
    market: coin, method: cfg.method, windowMin: cfg.windowMin, bandBps: cfg.bandBps,
    timestamp: Math.floor(Date.now() / 1000), hcTime: book.time ?? null,
    priceE8: Math.round(price * 1e8).toString(),
    sigma1mBpsE2: Math.round((risk?.sigma ?? 0) * 1e6),
    // Bounty reports (Rabbit, Brainrot_GG, 10 Dec): the 5m series refreshes every 30 min and can be up to 2 h old, so a
    // crash would not reach the tail in time. The tail is now also measured on the 1m series (refreshed every minute,
    // last 24 h) and the larger of the two is signed: a crash raises it within a minute.
    tailBpsPerHour: Math.round(Math.max(worstDrop(c5, 60), worstDrop(candles || [], 60, 1)) * 1e4),
    bidDepthUsdE6: (risk?.bands ?? []).map(b => Math.round(b.usd * 1e6).toString()),
    bands: (risk?.bands ?? []).map(b => b.bps),
  };
}

// Worst peak-to-trough fall observed over any window of `minutes`, from 5-minute candles (empirical tail risk).
export function worstDrop(c5, minutes, stepMin = 5) {
  const k = Math.max(1, Math.ceil(minutes / stepMin));
  let worst = 0;
  for (let i = 0; i < c5.length; i++) {
    let lo = Infinity; const ref = c5[i].c;
    for (let j = i + 1; j <= Math.min(c5.length - 1, i + k); j++) lo = Math.min(lo, c5[j].l);
    if (ref > 0 && lo < Infinity) worst = Math.max(worst, 1 - lo / ref);
  }
  return worst;
}
