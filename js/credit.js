// Credit underwriting from a Hyperliquid account (public read). PREVIEW: an Elysium contract cannot read
// HyperCore accounts until the read precompile ships, and cannot seize HyperCore collateral at all — so the
// output is a credit attestation (a score + limit) that markets may use for LTV boosts, not an enforceable loan.
import { account, book } from './hl.js';
import { mergeBooks, depthWithin, midOf } from './depth.js';

export async function underwrite(user) {
  const acct = await account(user);
  const av = acct.accountValue || 0;
  const coins = [...new Set(acct.positions.map(p => p.coin))].slice(0, 8);
  const books = new Map();
  await Promise.all(coins.map(async c => {
    try { const [f, k] = await Promise.all([book(c), book(c, 3)]); books.set(c, mergeBooks(f, k)); } catch {}
  }));
  const rows = acct.positions.map(p => {
    const b = books.get(p.coin), mid = b ? midOf(b) : null;
    const notional = Math.abs(p.value || 0);
    const exitSide = (p.size || 0) > 0 ? 'bid' : 'ask';
    const depth2 = b ? depthWithin(b, exitSide, 200, mid).usd : null;
    const coverage = depth2 && notional ? depth2 / notional : null;          // book within 2% vs position size
    const lf = coverage == null ? 0.5 : Math.min(1, coverage / 5);           // full credit when the book holds 5× the position
    const distLiq = p.liqPx && mid ? Math.abs(mid - p.liqPx) / mid : null;
    return { ...p, mid, notional, depth2, coverage, lf, distLiq };
  });
  const totalN = rows.reduce((s, r) => s + r.notional, 0);
  const effLev = av > 0 ? totalN / av : 0;
  const wLf = totalN ? rows.reduce((s, r) => s + r.lf * r.notional, 0) / totalN : 1;
  const nearLiq = rows.some(r => r.distLiq != null && r.distLiq < 0.1);
  const levFactor = Math.min(1, 3 / Math.max(1, effLev));
  const base = 0.5;
  const limit = Math.max(0, av * base * levFactor * wLf * (nearLiq ? 0.5 : 1));
  const score = Math.round(Math.max(0, Math.min(100, 100 * levFactor * wLf * (nearLiq ? 0.6 : 1) * (av > 1000 ? 1 : av / 1000))));
  return { user, acct, rows, effLev, wLf, levFactor, nearLiq, base, limit, score,
    steps: [
      { label: 'Account value', v: av },
      { label: `Base advance rate ${base * 100}%`, v: av * base },
      { label: `Leverage factor ×${levFactor.toFixed(2)} (effective ${effLev.toFixed(2)}×)`, v: av * base * levFactor },
      { label: `Exit-liquidity factor ×${wLf.toFixed(2)}`, v: av * base * levFactor * wLf },
      ...(nearLiq ? [{ label: 'A position is within 10% of liquidation ×0.5', v: limit }] : []),
    ] };
}
