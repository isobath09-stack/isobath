// Hyperliquid market-data adapter (read-only, public info endpoint).
// This is the off-chain path that works today. On Elysium the same data will come from the HyperCore read
// precompile (ArbOS upgrade ~4 weeks after mainnet); see contracts/src/PrecompileDepthSource.sol.
import { HL } from './config.js';

export const hlStatus = { ok: null, error: '', last: 0, calls: 0 };

async function info(body, timeoutMs = 10000) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(HL.info, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
    if (res.status === 429) throw Object.assign(new Error('Hyperliquid API rate limit — slowing down'), { kind: 'rate' });
    if (!res.ok) throw new Error(`Hyperliquid API answered HTTP ${res.status}`);
    hlStatus.ok = true; hlStatus.last = Date.now(); hlStatus.calls++;
    return await res.json();
  } catch (e) {
    hlStatus.ok = false; hlStatus.error = e.name === 'AbortError' ? 'Hyperliquid API timed out' : (e.message || 'Hyperliquid API unreachable');
    throw e;
  } finally { clearTimeout(t); }
}

const num = v => (v == null ? null : Number(v));

// Perp universe + live contexts: mark, oracle, mid, funding, open interest, 24h volume, impact prices.
export async function marketCtx() {
  const [meta, ctxs] = await info({ type: 'metaAndAssetCtxs' });
  const out = new Map();
  meta.universe.forEach((u, i) => {
    const c = ctxs[i] || {};
    out.set(u.name, { coin: u.name, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, mark: num(c.markPx), oracle: num(c.oraclePx),
      mid: num(c.midPx), funding: num(c.funding), oi: num(c.openInterest), dayVol: num(c.dayNtlVlm), prevDay: num(c.prevDayPx),
      impact: Array.isArray(c.impactPxs) ? c.impactPxs.map(Number) : null });
  });
  return out;
}

// L2 book. levels[0] = bids (best first), levels[1] = asks (best first). At most 20 levels per side,
// so Isobath reads two resolutions: full precision for the inner bands, aggregated for the outer ones.
export async function book(coin, nSigFigs = null) {
  const r = await info(nSigFigs ? { type: 'l2Book', coin, nSigFigs } : { type: 'l2Book', coin });
  const side = a => (a || []).map(l => ({ px: Number(l.px), sz: Number(l.sz), n: l.n }));
  return { coin, time: r.time, bids: side(r.levels?.[0]), asks: side(r.levels?.[1]), nSigFigs };
}

export async function candles(coin, interval = '1m', minutes = 1440) {
  const end = Date.now(), start = end - minutes * 60000;
  const r = await info({ type: 'candleSnapshot', req: { coin, interval, startTime: start, endTime: end } });
  return (r || []).map(c => ({ t: c.t, o: +c.o, h: +c.h, l: +c.l, c: +c.c, v: +c.v, n: c.n }));
}

// A trader's Hyperliquid account (public read): margin summary and open perp positions.
export async function account(user) {
  const r = await info({ type: 'clearinghouseState', user });
  const ms = r.marginSummary || {};
  return {
    accountValue: num(ms.accountValue), totalNtlPos: num(ms.totalNtlPos), marginUsed: num(ms.totalMarginUsed),
    withdrawable: num(r.withdrawable), maintenance: num(r.crossMaintenanceMarginUsed), time: r.time,
    positions: (r.assetPositions || []).map(p => p.position).filter(Boolean).map(p => ({
      coin: p.coin, size: num(p.szi), entry: num(p.entryPx), value: num(p.positionValue), upnl: num(p.unrealizedPnl),
      leverage: p.leverage ? { type: p.leverage.type, value: num(p.leverage.value) } : null, liqPx: num(p.liquidationPx), margin: num(p.marginUsed) })),
  };
}

// Spot balances of a Hyperliquid account (public read), e.g. HYPE held on HyperCore spot.
export async function spot(user) {
  const r = await info({ type: 'spotClearinghouseState', user });
  return (r.balances || []).map(b => ({ coin: b.coin, total: num(b.total), hold: num(b.hold) }));
}
