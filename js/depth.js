// Depth analytics: merged multi-resolution book, depth within ±bps, sell impact, depth-weighted price.
// Pure functions: the same maths is implemented in contracts/src/IsobathRiskEngine.sol.

// Merge a full-precision book (exact inner levels) with an aggregated book (wider reach).
export function mergeBooks(fine, coarse) {
  if (!coarse) return fine;
  const lastBid = fine.bids.at(-1)?.px ?? Infinity, lastAsk = fine.asks.at(-1)?.px ?? -Infinity;
  return {
    ...fine,
    bids: [...fine.bids, ...coarse.bids.filter(l => l.px < lastBid)],
    asks: [...fine.asks, ...coarse.asks.filter(l => l.px > lastAsk)],
    coarse: true,
  };
}

export const midOf = b => (b.bids[0] && b.asks[0] ? (b.bids[0].px + b.asks[0].px) / 2 : null);
export const spreadBps = b => { const m = midOf(b); return m ? (b.asks[0].px - b.bids[0].px) / m * 1e4 : null; };

// How far from mid the data actually reaches, per side (bps).
export function coverage(b, mid = midOf(b)) {
  return { bid: b.bids.length ? (mid - b.bids.at(-1).px) / mid * 1e4 : 0, ask: b.asks.length ? (b.asks.at(-1).px - mid) / mid * 1e4 : 0 };
}

// USD notional resting within `bps` of mid on one side. `partial` = the band reaches past the data.
export function depthWithin(b, side, bps, mid = midOf(b)) {
  const lv = side === 'bid' ? b.bids : b.asks, lim = side === 'bid' ? mid * (1 - bps / 1e4) : mid * (1 + bps / 1e4);
  let usd = 0;
  for (const l of lv) { if (side === 'bid' ? l.px < lim : l.px > lim) break; usd += l.px * l.sz; }
  const cov = coverage(b, mid)[side];
  return { usd, partial: cov < bps };
}

// Market-selling `usd` notional into the bids: average and worst price impact in bps.
export function sellImpact(b, usd, mid = midOf(b)) {
  let left = usd, got = 0, qty = 0, worst = mid;
  for (const l of b.bids) {
    const take = Math.min(left, l.px * l.sz);
    if (take <= 0) break;
    qty += take / l.px; got += take; left -= take; worst = l.px;
    if (left <= 0) break;
  }
  if (!qty) return { avgBps: 0, worstBps: 0, filled: 0, complete: usd <= 0 };
  const avg = got / qty;
  return { avgBps: (mid - avg) / mid * 1e4, worstBps: (mid - worst) / mid * 1e4, filled: got, complete: left <= 1e-9 };
}

// Largest sell (USD) whose worst price stays within `bps` — i.e. depthWithin on the bid side.
export const capacityAt = (b, bps, mid) => depthWithin(b, 'bid', bps, mid).usd;

// Depth-weighted price: size-weighted average of both sides within ±band, with linear decay by distance.
export function dwp(b, bandBps = 50, mid = midOf(b)) {
  let w = 0, pw = 0;
  for (const l of [...b.bids, ...b.asks]) {
    const d = Math.abs(l.px - mid) / mid * 1e4;
    if (d > bandBps) continue;
    const k = l.sz * l.px * (1 - d / bandBps);
    w += k; pw += k * l.px;
  }
  return w ? pw / w : mid;
}

// Cumulative curve for charts: [{bps, bidUsd, askUsd}] from 0 to maxBps.
export function curve(b, maxBps = 500, steps = 100, mid = midOf(b)) {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const bps = maxBps * i / steps;
    out.push({ bps, bid: depthWithin(b, 'bid', bps, mid).usd, ask: depthWithin(b, 'ask', bps, mid).usd });
  }
  return out;
}

// Add AMM sell-side depth (USD per bps band) on top of the book: amm(bps) -> USD.
export function withAmm(b, ammFn, mid = midOf(b)) {
  if (!ammFn) return b;
  return { ...b, ammFn, bidsAmm: true };
}
export function totalBidDepth(b, bps, mid = midOf(b)) {
  const d = depthWithin(b, 'bid', bps, mid);
  return { usd: d.usd + (b.ammFn ? b.ammFn(bps) : 0), book: d.usd, amm: b.ammFn ? b.ammFn(bps) : 0, partial: d.partial };
}
