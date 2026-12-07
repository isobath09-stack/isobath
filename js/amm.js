// Elysium AMM depth adapter: the deepest Uniswap v3 WHYPE/USDC pool on Elysium, read over JSON-RPC.
// Depth is computed by walking the pool's initialized ticks (per-interval liquidity) from the current price to each band
// edge, then capped at the pool's USDC balance.
import { ELYSIUM } from './config.js';

export const ammStatus = { ok: null, error: '', pool: null, fee: null };
const pad = s => s.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const SEL = { getPool: '0x1698ee82', slot0: '0x3850c7bd', liquidity: '0x1a686502', balanceOf: '0x70a08231',
  tickSpacing: '0xd0c93a7c', tickBitmap: '0x5339c296', ticks: '0xf30dba93' };
const encInt = n => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');   // int16/int24 args, two's complement
const sword = (h, i) => BigInt.asIntN(256, word(h, i));                              // signed return values (tick, liquidityNet)
const MAX_X = 0.10;   // walk ticks for up to a 10% HYPE/USD fall; wider bands get no extra AMM depth (conservative)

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
      const liq = Number(word(L, 0)), sq = Number(word(s0, 0)) / 2 ** 96, tick = Number(sword(s0, 1));
      if (liq > 0 && (!best || liq > best.liq)) best = { pool, fee, liq, sq, tick };
    }
    if (!best) { ammStatus.ok = false; ammStatus.error = 'No WHYPE/USDC v3 pool found on Elysium'; return null; }
    // Bounty report of 3 Dec (Asher): active liquidity only exists inside the current tick range, so extrapolating it to
    // 500 bps overstated depth (up to 19x for a narrow position). The pool can never pay out more USDC than it holds:
    // cap every band at the pool's USDC balance.
    const balUsd = Number(word(await call(ELYSIUM.USDC, SEL.balanceOf + pad(best.pool)), 0)) / 1e6;
    // Bounty report of 7 Dec: the balance cap also counts USDC parked in ranges beyond the band, so it never binds when
    // out-of-band liquidity exists. Fix: walk the initialized ticks from the current tick toward the band edge and add
    // each interval with its own liquidity (L changes by liquidityNet at every crossed tick), as the pool itself does.
    // token0 = USDC (0xb47c… < 0xba87…), token1 = WHYPE. sqrtP = sqrt(WHYPE_raw / USDC_raw).
    // Selling HYPE pushes sqrtP (and the tick) up; HYPE/USD falls by x when sqrtP' = sqrtP / sqrt(1 − x).
    const segs = await tickSegments(best);
    const usd = bps => {
      const x = Math.min(MAX_X, bps / 1e4), sq2 = best.sq / Math.sqrt(1 - x);
      let out = 0;
      for (const { a, b, L } of segs) { if (a >= sq2) break; out += L * (1 / a - 1 / Math.min(b, sq2)); }
      return Math.min(balUsd, out / 1e6);
    };
    Object.assign(ammStatus, { ok: true, pool: best.pool, fee: best.fee, error: '' });
    usd.meta = { pool: best.pool, fee: best.fee, usdcInPool: balUsd };
    return usd;
  } catch (e) { ammStatus.ok = false; ammStatus.error = e.message || 'Elysium RPC unreachable'; return null; }
}

// Price intervals [a, b] (in sqrtP) from the current price up to the MAX_X band edge, each with its active liquidity L.
async function tickSegments({ pool, liq, sq, tick }) {
  const ts = Number(sword(await call(pool, SEL.tickSpacing), 0));
  if (!(ts > 0)) throw new Error('Bad tickSpacing');
  const sqEnd = sq / Math.sqrt(1 - MAX_X), endTick = Math.ceil(Math.log(sqEnd ** 2) / Math.log(1.0001));
  const sqAt = t => Math.pow(1.0001, t / 2);
  const ticks = [];   // initialized ticks strictly above the current tick, up to the band edge
  const first = Math.floor(tick / ts) + 1, last = Math.floor(endTick / ts);
  for (let w = first >> 8; w <= last >> 8; w++) {
    const bm = word(await call(pool, SEL.tickBitmap + encInt(w)), 0);
    if (bm === 0n) continue;
    for (let bit = 0; bit < 256; bit++) {
      const c = w * 256 + bit;
      if (c >= first && c <= last && (bm >> BigInt(bit)) & 1n) ticks.push(c * ts);
    }
  }
  if (ticks.length > 400) throw new Error('Too many initialized ticks in band');
  const nets = await Promise.all(ticks.map(t => call(pool, SEL.ticks + encInt(t)).then(h => Number(sword(h, 1)))));
  const segs = []; let a = sq, L = liq;
  ticks.forEach((t, i) => {
    const b = Math.min(sqAt(t), sqEnd);
    if (b > a && L > 0) segs.push({ a, b, L });
    a = Math.max(a, b); L += nets[i];   // crossing upward adds liquidityNet
  });
  if (sqEnd > a && L > 0) segs.push({ a, b: sqEnd, L });
  return segs;
}
