// Elysium AMM depth adapter: the deepest Uniswap v3 WHYPE/USDC pool on Elysium, read over JSON-RPC.
// Depth is computed from the pool's active liquidity L, so it is exact only while the price stays inside
// the current tick range — the UI labels it "in-range estimate".
import { ELYSIUM } from './config.js';

export const ammStatus = { ok: null, error: '', pool: null, fee: null };
const pad = s => s.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const SEL = { getPool: '0x1698ee82', slot0: '0x3850c7bd', liquidity: '0x1a686502', balanceOf: '0x70a08231' };

async function call(to, data) {
  for (let i = 0; ; i++) {
    try { return await callOnce(to, data); }
    catch (e) { if (i >= 3 || !/rate|429|limit/i.test(e.message || '')) throw e; await new Promise(r => setTimeout(r, 1000 * 2 ** i)); }
  }
}
async function callOnce(to, data) {
  // 8 s timeout: a slow or hanging RPC must never block HYPE's book (or the keeper) indefinitely.
  const res = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }) });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const word = (h, i) => BigInt('0x' + (h.slice(2 + i * 64, 2 + i * 64 + 64) || '0'));

// Returns fn(bps) -> USD of HYPE that can be sold into the pool before HYPE/USD drops by bps.
let pools = null;
export async function hypeAmmDepth() {
  try {
    let best = null;
    // Pool addresses never change: look them up once, then only read liquidity and price (fewer RPC calls).
    if (!pools) {
      const found = [];
      for (const fee of [500, 3000, 10000]) {
        const r = await call(ELYSIUM.V3_FACTORY, SEL.getPool + pad(ELYSIUM.WHYPE) + pad(ELYSIUM.USDC) + pad(fee.toString(16)));
        const pool = '0x' + r.slice(-40);
        if (!/^0x0{40}$/.test(pool)) found.push({ fee, pool });
      }
      pools = found;
    }
    for (const { fee, pool } of pools) {
      const [L, s0] = await Promise.all([call(pool, SEL.liquidity), call(pool, SEL.slot0)]);
      const liq = Number(word(L, 0)), sq = Number(word(s0, 0)) / 2 ** 96;
      if (liq > 0 && (!best || liq > best.liq)) best = { pool, fee, liq, sq };
    }
    if (!best) { ammStatus.ok = false; ammStatus.error = 'No WHYPE/USDC v3 pool found on Elysium'; return null; }
    // Bounty report of 3 Dec (Asher): active liquidity only exists inside the current tick range, so extrapolating it to
    // 500 bps overstated depth (up to 19x for a narrow position). The pool can never pay out more USDC than it holds:
    // cap every band at the pool's USDC balance.
    const balUsd = Number(word(await call(ELYSIUM.USDC, SEL.balanceOf + pad(best.pool)), 0)) / 1e6;
    Object.assign(ammStatus, { ok: true, pool: best.pool, fee: best.fee, error: '' });
    // token0 = USDC (0xb47c… < 0xba87…), token1 = WHYPE. sqrtP = sqrt(WHYPE_raw / USDC_raw).
    // Selling HYPE pushes sqrtP up; HYPE/USD falls by x when sqrtP' = sqrtP / sqrt(1 − x). USDC out = L·(1/sqrtP − 1/sqrtP').
    const usd = bps => { const x = Math.min(0.99, bps / 1e4); const sq2 = best.sq / Math.sqrt(1 - x); return Math.min(balUsd, best.liq * (1 / best.sq - 1 / sq2) / 1e6); };
    usd.meta = { pool: best.pool, fee: best.fee, usdcInPool: balUsd };
    return usd;
  } catch (e) { ammStatus.ok = false; ammStatus.error = e.message || 'Elysium RPC unreachable'; return null; }
}
