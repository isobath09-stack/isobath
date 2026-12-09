// KNTQ market for the Isobath keeper (9 Dec 2026). Same pattern as keeper/khype.mjs, for Kinetiq's KNTQ:
//   price  = HYPE price x median KNTQ/HYPE pool ratio over the last RATIO_WINDOW_MIN minutes
//            (a short pool spike cannot move the price: median, plus a jump brake below).
//   depth  = for each band b: min(KNTQ you can sell into the native HYPE/KNTQ v4 pool at <= b/4 average impact,
//                                 HYPE book depth within b/2)
//            -> a liquidation sells KNTQ -> HYPE -> USDC, so each leg gets half of the band.
//            The pool's 0.3% swap fee is taken out of the impact (measured against the mid net of the fee, KH-01);
//            the liquidation bonus pays the fee.
//   sigma, tail = HYPE's x VOL_MULT (KNTQ moves more than HYPE; 3x by default).
// Pool: Uniswap v4 native HYPE / KNTQ, fee 0.30%, tick spacing 60, NO hook (nothing upgradeable to pin).
//   pool id 0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a (key checked at load).
// Safety brake: no KNTQ report at all (oracle goes stale, KNTQ borrowing and new deposits pause, repay and closing
// stay open) when any of these fails:
//   1. the Quoter can sell a small amount of KNTQ at a sane impact (the pool is not blocked);
//   2. the pool ratio did not jump more than MAX_JUMP from the rolling median (no single-block manipulation);
//   3. at least MIN_SAMPLES ratio samples are in the window (no report right after a restart);
//   4. depth within 200 bps is at least MIN_DEPTH_USD.
import { keccak256 } from '../js/evm.js';

const env = process.env;
export const KNTQ = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0';
const NATIVE = '0x0000000000000000000000000000000000000000';
export const POOL_ID = '0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a';
const HOOK = NATIVE, FEE = 3000, TICK_SPACING = 60;
const STATE_VIEW = '0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE', QUOTER = '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5';
const BANDS = [10, 25, 50, 100, 200, 500];
export const RATIO_WINDOW_MIN = Number(env.RATIO_WINDOW_MIN || 30), DEPTH_WINDOW_MIN = Number(env.DEPTH_WINDOW_MIN || 30);
const MAX_JUMP = Number(env.MAX_JUMP || 0.15), MIN_SAMPLES = Number(env.MIN_SAMPLES || 6);
// Warm-up (bounty report, 9 Dec): enough samples AND enough time, each with its own fresh sell curve.
const WARMUP_MIN = Number(env.WARMUP_MIN || 10);
const MAX_SMALL_IMPACT_BPS = Number(env.MAX_SMALL_IMPACT_BPS || 80);   // includes the 30 bps fee
const MIN_DEPTH_USD = Number(env.KNTQ_MIN_DEPTH_USD || 2000);
const VOL_MULT = Number(env.VOL_MULT || 3);
const CHUNK_BPS = Number(env.CHUNK_BPS || 250);   // engine reads depthAt(bonusBps / 2) = 250 bps
for (const [n, v, lo, hi] of [['RATIO_WINDOW_MIN', RATIO_WINDOW_MIN, 1, 240], ['DEPTH_WINDOW_MIN', DEPTH_WINDOW_MIN, 1, 240], ['MAX_JUMP', MAX_JUMP, 0.01, 0.5],
  ['MIN_SAMPLES', MIN_SAMPLES, 1, 100], ['WARMUP_MIN', WARMUP_MIN, 0, 120], ['MAX_SMALL_IMPACT_BPS', MAX_SMALL_IMPACT_BPS, 31, 500], ['KNTQ_MIN_DEPTH_USD', MIN_DEPTH_USD, 100, 1e9],
  ['VOL_MULT', VOL_MULT, 1, 20], ['CHUNK_BPS', CHUNK_BPS, 201, 499]])
  if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`Config ${n}=${v} is not a number between ${lo} and ${hi}: not starting`);   // bounty report, 9 Dec
// Bounty report (9 Dec evening): the warm-up is measured on the samples, so it must fit inside the sample window.
if (!(WARMUP_MIN < RATIO_WINDOW_MIN && WARMUP_MIN < DEPTH_WINDOW_MIN)) throw new Error(`Config WARMUP_MIN=${WARMUP_MIN} must be below RATIO_WINDOW_MIN and DEPTH_WINDOW_MIN: not starting`);

const w = v => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0');
const word = (h, i) => BigInt('0x' + (h.slice(2 + i * 64, 2 + i * 64 + 64) || '0'));
// native HYPE (address 0) is always currency0; KNTQ is currency1 -> selling KNTQ is oneForZero
const KEY_WORDS = w(NATIVE) + w(KNTQ) + w(FEE) + w(TICK_SPACING) + w(HOOK);
if (keccak256('0x' + KEY_WORDS) !== POOL_ID) throw new Error('KNTQ pool key does not match the pool id');
const SEL_SLOT0 = keccak256('getSlot0(bytes32)').slice(0, 10);
const SEL_QUOTE = keccak256('quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))').slice(0, 10);
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };   // true median (bounty report, 9 Dec)
const SEL_DECIMALS = keccak256('decimals()').slice(0, 10), SEL_SYMBOL = keccak256('symbol()').slice(0, 10);

/** One KNTQ adapter per keeper process. rpc(method, params) is the keeper's own JSON-RPC helper. */
export function kntqAdapter(rpc, log = () => {}) {
  // Bounty report (9 Dec): every read of one round is pinned to ONE block, so a price move during the ~40 quotes
  // cannot make a big sale look impact-free (or the reverse).
  let tag = 'latest';
  const call = (to, data) => rpc('eth_call', [{ to, data }, tag]);
  let dec = null;
  const ratios = [], depths = [];   // { at, v } and { at, bands }
  let curve = null, curveAt = 0;

  async function quote(amountWei) {
    const data = SEL_QUOTE + w(0x20) + KEY_WORDS + w(0) + w(amountWei) + w(0x100) + w(0);
    // A revert means the pool cannot fill this amount. Any other error is retried; if it persists the round is skipped:
    // a flaky RPC must never be read as "the pool is empty".
    for (let i = 0; ; i++) {
      try { return word(await call(QUOTER, data), 0); }
      catch (e) {
        if (e.rpcCode === 3 || /revert/i.test(e.message || '')) return null;   // custom errors too (bounty report, 9 Dec)
        if (i >= 3) throw new Error('KNTQ Quoter unreachable (' + (e.message || e) + '): report not posted');
        await new Promise(r => setTimeout(r, 800 * 2 ** i));
      }
    }
  }
  async function midRatio() {   // HYPE per KNTQ at the pool price, no fee
    const sq = Number(word(await call(STATE_VIEW, SEL_SLOT0 + POOL_ID.slice(2)), 0)) / 2 ** 96;
    if (!(sq > 0)) throw new Error('KNTQ pool price unavailable: report not posted');
    // raw KNTQ per raw HYPE = sq^2  ->  HYPE per KNTQ (whole tokens) = 10^(dec-18) / sq^2
    return 10 ** (dec - 18) / (sq * sq);
  }
  // Sell curve (KNTQ amount -> average impact in bps, fee taken out), refreshed at most once a minute.
  async function sellCurve(mid, fresh) {
    if (!fresh && curve && Date.now() - curveAt < 60000) return curve;
    const pts = []; let small = null;
    for (let k = 0, amt = 20; k < 40; k++, amt *= 1.5) {     // 20 KNTQ (~$4) upward
      const wei = BigInt(Math.round(amt * 1e6)) * 10n ** BigInt(dec - 6);
      const out = await quote(wei);
      await new Promise(r => setTimeout(r, process.env.NOWAIT ? 0 : 120));
      if (out == null || out === 0n) break;
      const rate = Number(out) / 1e18 / amt;             // HYPE received per KNTQ, average
      if (small == null) small = Math.max(0, 1 - rate / mid) * 1e4;
      // Bounty report KH-01 (agiex, 9 Dec): impact is measured against the pool MID net of the exact 0.30% swap fee, not
      // against the first fill. Measuring against the first fill dropped whatever slippage that fill already had, so a
      // pool that is thin at the current price with a wall just beyond could report the wall as zero-impact depth.
      // Only the fee is left out (the liquidation bonus pays it); every bit of price movement now counts.
      const impact = Math.max(0, 1 - rate / (mid * (1 - FEE / 1e6))) * 1e4;
      pts.push({ amt, impact });
      if (impact > 300) break;
    }
    curve = { pts, small }; curveAt = Date.now(); return curve;
  }

  /** Start-up check: reads KNTQ's decimals and symbol and the pool price. Throws if anything is off. */
  async function check() {
    const sym = await call(KNTQ, SEL_SYMBOL);
    if (!Buffer.from(sym.slice(2), 'hex').toString('latin1').includes('KNTQ')) throw new Error('KNTQ address does not answer "KNTQ": stopped');
    dec = Number(word(await call(KNTQ, SEL_DECIMALS), 0));
    if (!(dec >= 6 && dec <= 18)) throw new Error('KNTQ decimals ' + dec + ' not supported');
    const mid = await midRatio();
    log(`KNTQ pool ok · 1 KNTQ = ${mid.toFixed(6)} HYPE · ${dec} decimals · pool fee 0.30%, no hook`);
  }

  /** hypeRep: the HYPE report measured this round. Returns the KNTQ report, or throws (nothing gets posted). */
  async function report(hypeRep, hypeDepthAt, veto) {
    if (dec == null) await check();
    const now = Date.now();
    tag = await rpc('eth_blockNumber', []);   // pin this round to one block
    try {
    const mid = await midRatio();
    // Bounty report (9 Dec): prune expired samples BEFORE the jump check, so a real move larger than MAX_JUMP pauses
    // the market for at most RATIO_WINDOW_MIN minutes instead of deadlocking it forever.
    while (ratios.length && now - ratios[0].at > RATIO_WINDOW_MIN * 60000) ratios.shift();
    while (depths.length && now - depths[0].at > DEPTH_WINDOW_MIN * 60000) depths.shift();
    if (ratios.length) {
      const m0 = median(ratios.map(r => r.v));
      if (Math.abs(mid / m0 - 1) > MAX_JUMP) throw new Error(`KNTQ pool ratio jumped ${((mid / m0 - 1) * 100).toFixed(1)}% from the median: report not posted`);
    }
    // Bounty report (Brainrot_GG, 9 Dec): a fresh sell curve EVERY round. A liquidity pull leaves slot0 unchanged,
    // so a cached curve could post pre-drain depth; quoting the pool each round closes that window.
    const { pts, small } = await sellCurve(mid, true);
    // a failed curve is never cached (bounty report, 9 Dec): the next tick quotes the pool again
    if (!pts.length || small > MAX_SMALL_IMPACT_BPS) { curve = null; throw new Error('KNTQ pool refuses or overcharges a small sale: report not posted'); }
    const hypeUsd = Number(hypeRep.priceE8) / 1e8;
    // Bounty report (9 Dec): contiguous prefix only. Stop at the first point above the limit, never pick a later one.
    // Bounty report (Saroka, 9 Dec): value depth at the SAME price the report posts (the median including this sample),
    // so the engine's seizure (depth USD / reported price) is exactly the KNTQ amount the pool absorbs.
    const medC = median([...ratios.map(r => r.v), mid]);
    const leg = b => { let a = 0; for (const p of pts) { if (p.impact > b / 4) break; a = p.amt; } return a * Math.min(medC, mid) * hypeUsd; };   // the lower of median and live ratio
    let bands = BANDS.map(b => BigInt(Math.floor(Math.min(leg(b), hypeDepthAt(b / 2)) * 1e6)));
    for (let i = 1; i < 6; i++) if (bands[i] < bands[i - 1]) bands[i] = bands[i - 1];   // cumulative
    // Band clamp at the chunk point (same fix as kHYPE, bounty report Saroka 7 Dec)
    {
      const at = BigInt(Math.floor(Math.min(leg(CHUNK_BPS), hypeDepthAt(CHUNK_BPS / 2)) * 1e6));
      if (at >= bands[4]) { const cap = bands[4] + (at - bands[4]) * 300n / BigInt(CHUNK_BPS - 200); if (bands[5] > cap) bands[5] = cap; }
    }
    if (bands[4] < BigInt(Math.round(MIN_DEPTH_USD * 1e6))) throw new Error(`KNTQ depth within 200 bps below $${MIN_DEPTH_USD}: report not posted`);
    const same = (orig, v) => (typeof orig === 'bigint' ? BigInt(v) : typeof orig === 'string' ? String(v) : v);
    const sig = same(hypeRep.sigma1mBpsE2, Math.round(Number(hypeRep.sigma1mBpsE2) * VOL_MULT));
    const tail = same(hypeRep.tailBpsPerHour, Math.round(Number(hypeRep.tailBpsPerHour) * VOL_MULT));
    // External cross-check (bounty report, Brainrot_GG, 9 Dec): the runner's veto sees the live and median ratio
    // BEFORE this round is committed, so a vetoed round never enters the median either.
    // Bounty report (9 Dec evening): the veto also gets KNTQ's sigma and tail (HYPE's x VOL_MULT), so the runner's
    // volatility ceilings are checked BEFORE the sample is committed, not after.
    if (veto) await veto({ mid, median: medC, sigma: Number(sig), tail: Number(tail), now });   // same clock as the pool samples (bounty report, 9 Dec night)
    // Bounty report (9 Dec): a sample enters the median and the depth window only after EVERY check passed,
    // so rejected rounds (thin or blocked pool) can never shift the price.
    ratios.push({ at: now, v: mid });
    depths.push({ at: now, bands });
    const med = median(ratios.map(r => r.v));
    bands = bands.map((_, i) => depths.reduce((m, d) => (d.bands[i] < m ? d.bands[i] : m), bands[i]));
    // Bounty report (9 Dec evening): warm-up measured on the samples themselves (oldest sample in the window), not on
    // process uptime, so after any outage that emptied the window the keeper again waits WARMUP_MIN minutes of samples.
    const span = now - ratios[0].at;
    if (ratios.length < MIN_SAMPLES || span < WARMUP_MIN * 60000) throw new Error(`KNTQ warming up (${ratios.length}/${MIN_SAMPLES} samples over ${Math.floor(span / 60000)}/${WARMUP_MIN} min): report not posted yet`);
    return { ...hypeRep, priceE8: BigInt(Math.round(hypeUsd * med * 1e8)), sigma1mBpsE2: sig, tailBpsPerHour: tail,
      bidDepthUsdE6: bands.map(String), meta: { mid, median: med, samples: ratios.length, small } };
    } finally { tag = 'latest'; }
  }
  return { check, report };
}

/** Bid depth in USD within `bps`, from a report's six bands (USDC e6), interpolated like IsobathRiskEngine.depthAt. */
export function bandDepthAt(bandsE6, bps) {
  let prevB = 0, prevD = 0;
  for (let i = 0; i < 6; i++) {
    const b = BANDS[i]; let d = Number(bandsE6[i]) / 1e6; if (d < prevD) d = prevD;
    if (bps <= b) return prevD + (d - prevD) * (bps - prevB) / (b - prevB);
    prevB = b; prevD = d;
  }
  return prevD;
}
