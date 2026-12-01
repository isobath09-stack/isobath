// Credit underwriting from a Hyperliquid account (public read). PREVIEW: an Elysium contract cannot read
// HyperCore accounts until the read precompile ships, and cannot seize HyperCore collateral at all — so the
// output is a credit attestation (a score + limit) that markets may use for LTV boosts, not an enforceable loan.
import { account, book, spot } from './hl.js';
import { mergeBooks, depthWithin, midOf, sellImpact } from './depth.js';

// Buying `usd` notional from the asks (closing a short): average impact in bps, mirror of sellImpact.
function buyImpact(b, usd, mid) {
  let left = usd, paid = 0, qty = 0;
  for (const l of b.asks) { const take = Math.min(left, l.px * l.sz); if (take <= 0) break; qty += take / l.px; paid += take; left -= take; if (left <= 0) break; }
  if (!qty) return { avgBps: 0, complete: usd <= 0 };
  return { avgBps: (paid / qty - mid) / mid * 1e4, complete: left <= 1e-9 };
}
const closeCost = (b, side, usd, mid) => side === 'bid' ? sellImpact(b, usd, mid) : buyImpact(b, usd, mid);
// Largest notional that closes at an average cost of at most `bps`.
function maxWithin(b, side, bps, mid) {
  let lo = 0, hi = depthWithin(b, side, 2 * bps, mid).usd;
  for (let i = 0; i < 30 && hi - lo > 1; i++) { const m = (lo + hi) / 2, c = closeCost(b, side, m, mid); if (c.complete && c.avgBps <= bps) lo = m; else hi = m; }
  return lo;
}
const deepBook = async c => { const [f, k4, k3] = await Promise.all([book(c), book(c, 4), book(c, 3)]); return mergeBooks(mergeBooks(f, k4), k3); };

export async function underwrite(user) {
  const [acct, bal] = await Promise.all([account(user), spot(user).catch(() => [])]);
  const av = acct.accountValue || 0;
  const hypeAmt = bal.find(b => b.coin === 'HYPE')?.total || 0;
  const coins = [...new Set([...acct.positions.map(p => p.coin), ...(hypeAmt > 0 ? ['HYPE'] : [])])].slice(0, 10);
  const books = new Map();
  await Promise.all(coins.map(async c => { try { books.set(c, await deepBook(c)); } catch {} }));
  const rows = acct.positions.map(p => {
    const b = books.get(p.coin), mid = b ? midOf(b) : null;
    const notional = Math.abs(p.value || 0);
    const exitSide = (p.size || 0) > 0 ? 'bid' : 'ask';
    const depth2 = b ? depthWithin(b, exitSide, 200, mid).usd : null;
    const coverage = depth2 && notional ? depth2 / notional : null;          // book within 2% vs position size
    const lf = coverage == null ? 0.5 : Math.min(1, coverage / 5);           // full credit when the book holds 5× the position
    const distLiq = p.liqPx && mid ? Math.abs(mid - p.liqPx) / mid : null;
    const cc = b && notional ? closeCost(b, exitSide, notional, mid) : null;
    const depth1 = b ? depthWithin(b, exitSide, 100, mid).usd : null;
    return { ...p, mid, notional, depth2, coverage, lf, distLiq, exitSide,
      exitBps: cc ? (cc.complete ? cc.avgBps : Infinity) : null, exitUsd: cc && cc.complete ? notional * cc.avgBps / 1e4 : null,
      share1: depth1 ? notional / depth1 : null, safe50: b ? maxWithin(b, exitSide, 50, mid) : null };
  });
  let hype = null;
  if (hypeAmt > 0 && books.get('HYPE')) {
    // Spot HYPE sells into the HYPE/USDC spot book (@107 on HyperCore); fall back to the perp book if it can't be read.
    const perp = books.get('HYPE'), perpMid = midOf(perp);
    let b = perp, venue = 'perp';
    try { const sb = await deepBook('@107'), sm = midOf(sb); if (sm && Math.abs(sm - perpMid) / perpMid < 0.05) { b = sb; venue = 'spot'; } } catch {}
    const mid = midOf(b), value = hypeAmt * mid, cc = sellImpact(b, value, mid);
    hype = { amount: hypeAmt, mid, value, venue, exitBps: cc.complete ? cc.avgBps : Infinity, exitUsd: cc.complete ? value * cc.avgBps / 1e4 : null };
  }
  const totalN = rows.reduce((s, r) => s + r.notional, 0);
  const effLev = av > 0 ? totalN / av : 0;
  const wLf = totalN ? rows.reduce((s, r) => s + r.lf * r.notional, 0) / totalN : 1;
  const nearLiq = rows.some(r => r.distLiq != null && r.distLiq < 0.1);
  const levFactor = Math.min(1, 3 / Math.max(1, effLev));
  const base = 0.5;
  const limit = Math.max(0, av * base * levFactor * wLf * (nearLiq ? 0.5 : 1));
  const score = Math.round(Math.max(0, Math.min(100, 100 * levFactor * wLf * (nearLiq ? 0.6 : 1) * (av > 1000 ? 1 : av / 1000))));
  return { user, acct, rows, hype, effLev, wLf, levFactor, nearLiq, base, limit, score,
    steps: [
      { label: 'Account value', v: av },
      { label: `Base advance rate ${base * 100}%`, v: av * base },
      { label: `Leverage factor ×${levFactor.toFixed(2)} (effective ${effLev.toFixed(2)}×)`, v: av * base * levFactor },
      { label: `Exit-liquidity factor ×${wLf.toFixed(2)}`, v: av * base * levFactor * wLf },
      ...(nearLiq ? [{ label: 'A position is within 10% of liquidation ×0.5', v: limit }] : []),
    ] };
}
