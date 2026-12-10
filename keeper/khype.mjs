// kHYPE market for the Isobath keeper (7 Dec 2026). Turns the HYPE report into a kHYPE report:
//   price  = HYPE price x min(1, median kHYPE/WHYPE pool ratio over the last RATIO_WINDOW_MIN minutes)
//            -> kHYPE is never valued above 1 HYPE (it redeems for ~1.028 HYPE, but only after an unstaking delay),
//               and a short pool spike up or down cannot move the price (median).
//   depth  = for each band b: min(kHYPE you can sell into the kHYPE/WHYPE v4 pool at <= b/4 average impact,
//                                 HYPE book depth within b/2)
//            -> a liquidation sells kHYPE -> WHYPE -> USDC, so each leg gets half of the band.
//   sigma, tail = HYPE's (kHYPE follows HYPE).
// Safety brake: no kHYPE report at all (the oracle goes stale, kHYPE borrowing and new deposits pause, repay and
// closing stay open) when any of these fails:
//   1. the pool's hook (AVRHook, an upgradeable proxy) still runs the implementation pinned at start, or HOOK_IMPL;
//   2. the Quoter can sell a small amount of kHYPE at a sane impact (the pool is not blocked);
//   3. the pool ratio is between MIN_RATIO and MAX_RATIO (no depeg beyond what we accept, no broken pool).
import { keccak256 } from '../js/evm.js';

const env = process.env;
export const KHYPE = '0x248888D396A546A69A188f3Deb476964e581E9d0';
const WHYPE = '0xba876237b0f021a6c6d852d6c26e107997cc5e81';
export const POOL_ID = '0x890fc38d3b7ce4482eaab02250be48f596aec0b60c10f29fa2d1ccf356c3740c';
const HOOK = '0x8129bab872318a64b0e6212c6c491feed06c3de3';
const FEE = 0x800000, TICK_SPACING = 1;                     // dynamic fee, from the pool key (checked against POOL_ID)
const STATE_VIEW = '0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE', QUOTER = '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5';
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';   // EIP-1967 implementation
const BANDS = [10, 25, 50, 100, 200, 500];
const RATIO_WINDOW_MIN = Number(env.RATIO_WINDOW_MIN || 30), DEPTH_WINDOW_MIN = Number(env.DEPTH_WINDOW_MIN || 30);
const MIN_RATIO = Number(env.MIN_RATIO || 0.97), MAX_RATIO = Number(env.MAX_RATIO || 1.10);
const MAX_SMALL_IMPACT_BPS = Number(env.MAX_SMALL_IMPACT_BPS || 50);
const MIN_DEPTH_USD = Number(env.KHYPE_MIN_DEPTH_USD || 5000);
const CHUNK_BPS = Number(env.CHUNK_BPS || 250);   // engine reads depthAt(bonusBps / 2) = 250 bps
// Bounty report (9 Dec evening): warm-up after a restart, like the KNTQ keeper. No kHYPE report until MIN_SAMPLES accepted
// samples spread over WARMUP_MIN minutes are in the window (measured on the samples, not on process uptime).
const MIN_SAMPLES = Number(env.MIN_SAMPLES || 6), WARMUP_MIN = Number(env.WARMUP_MIN || 3);
// Bounty report (Rabbit, GHSA-hjgj, 10 Dec): jump brake like kntq.mjs. kHYPE/WHYPE moves slowly (staking yield), so a
// sample more than MAX_JUMP away from the window median is refused instead of entering it.
const MAX_JUMP = Number(env.KHYPE_MAX_JUMP || 0.01);
for (const [n, v, lo, hi] of [['RATIO_WINDOW_MIN', RATIO_WINDOW_MIN, 1, 240], ['DEPTH_WINDOW_MIN', DEPTH_WINDOW_MIN, 1, 240], ['MIN_RATIO', MIN_RATIO, 0.5, 1], ['MAX_RATIO', MAX_RATIO, 1, 2],
  ['MAX_SMALL_IMPACT_BPS', MAX_SMALL_IMPACT_BPS, 1, 500], ['KHYPE_MIN_DEPTH_USD', MIN_DEPTH_USD, 100, 1e9], ['CHUNK_BPS', CHUNK_BPS, 201, 499],
  ['MIN_SAMPLES', MIN_SAMPLES, 1, 100], ['WARMUP_MIN', WARMUP_MIN, 0, Math.min(RATIO_WINDOW_MIN, DEPTH_WINDOW_MIN) - 1], ['KHYPE_MAX_JUMP', MAX_JUMP, 0.001, 0.1]])
  if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`Config ${n}=${v} is not a number between ${lo} and ${hi}: not starting`);   // bounty report, 9 Dec
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };   // true median (bounty report, 9 Dec)


const w = v => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0');
const word = (h, i) => BigInt('0x' + (h.slice(2 + i * 64, 2 + i * 64 + 64) || '0'));
const [C0, C1] = BigInt(KHYPE) < BigInt(WHYPE) ? [KHYPE, WHYPE] : [WHYPE, KHYPE];
const SELL_ZERO_FOR_ONE = C0.toLowerCase() === KHYPE.toLowerCase();
const KEY_WORDS = w(C0) + w(C1) + w(FEE) + w(TICK_SPACING) + w(HOOK);
if (keccak256('0x' + KEY_WORDS) !== POOL_ID) throw new Error('kHYPE pool key does not match the pool id');
const SEL_SLOT0 = keccak256('getSlot0(bytes32)').slice(0, 10);
const SEL_QUOTE = keccak256('quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))').slice(0, 10);

/** One kHYPE adapter per keeper process. rpc(method, params) is the keeper's own JSON-RPC helper. */
export function khypeAdapter(rpc, log = () => {}) {
  // Same fixes as the KNTQ keeper (bounty report, 9 Dec): one pinned block per round, contiguous depth prefix,
  // and a ratio sample enters the median only after every check passed.
  let tag = 'latest';
  const call = (to, data) => rpc('eth_call', [{ to, data }, tag]);
  // Bounty report (9 Dec evening): the pinned hook implementation must come from HOOK_IMPL (set once on Railway).
  // Pinning whatever is live at start-up would let any restart (redeploy or watchdog) silently accept an upgraded hook.
  // Without HOOK_IMPL the keeper starts, logs the implementation it sees, and refuses to post (DRY runs excepted).
  const pinnedImpl = (env.HOOK_IMPL || '').trim().toLowerCase() || null;
  if (pinnedImpl && !/^0x[0-9a-f]{40}$/.test(pinnedImpl)) throw new Error(`HOOK_IMPL=${pinnedImpl} is not an address: not starting`);
  const DRY = env.DRY === '1';
  const ratios = [], depths = [];   // { at, v } and { at, bands }
  let curve = null, curveAt = 0;

  async function hookImpl() { return '0x' + (await rpc('eth_getStorageAt', [HOOK, IMPL_SLOT, 'latest'])).slice(-40).toLowerCase(); }
  async function quote(amount) {
    const data = SEL_QUOTE + w(0x20) + KEY_WORDS + w(SELL_ZERO_FOR_ONE ? 1 : 0) + w(amount) + w(0x100) + w(0);
    // A revert means the pool cannot fill this amount (end of the curve). Any other error (rate limit, timeout) is retried,
    // and if it persists the round is skipped: a flaky RPC must never be read as "the pool is empty" (dry run of 7 Dec).
    for (let i = 0; ; i++) {
      try { return word(await call(QUOTER, data), 0); }
      catch (e) {
        if (e.rpcCode === 3 || /revert/i.test(e.message || '')) return null;
        if (i >= 3) throw new Error('kHYPE Quoter unreachable (' + (e.message || e) + '): report not posted');
        await new Promise(r => setTimeout(r, 800 * 2 ** i));
      }
    }
  }
  async function midRatio() {   // WHYPE per kHYPE at the pool price, no fee
    const sq = Number(word(await call(STATE_VIEW, SEL_SLOT0 + POOL_ID.slice(2)), 0)) / 2 ** 96;
    if (!(sq > 0)) throw new Error('kHYPE pool price unavailable: report not posted');
    return SELL_ZERO_FOR_ONE ? sq * sq : 1 / (sq * sq);
  }
  // Sell curve (kHYPE amount -> average impact in bps), refreshed at most once a minute.
  async function sellCurve(mid) {
    // Bounty report (Brainrot_GG, 9 Dec): no cache. Every round quotes the pool again, so a liquidity pull
    // (which leaves slot0 unchanged) shows up in the very next report.
    const pts = [];
    for (let k = 0, amt = 0.1; k < 45; k++, amt *= 1.5) {
      const wei = BigInt(Math.round(amt * 1e6)) * 10n ** 12n;
      const out = await quote(wei);
      await new Promise(r => setTimeout(r, process.env.NOWAIT ? 0 : 120));   // gentle on the public RPC
      if (out == null || out === 0n) break;
      const impact = Math.max(0, 1 - Number(out) / Number(wei) / mid) * 1e4;
      pts.push({ amt, impact });
      if (impact > 300) break;
    }
    curve = pts; curveAt = Date.now(); return pts;
  }

  /** Start-up check: pins the hook implementation and logs what it found. Throws if the pool cannot be read. */
  async function check() {
    const impl = await hookImpl();
    if (!pinnedImpl) log(`HOOK_IMPL is not set. The kHYPE hook implementation live now is ${impl}. Check it, then set HOOK_IMPL=${impl} on Railway.${DRY ? '' : ' No kHYPE report until then.'}`);
    else if (impl !== pinnedImpl) log(`kHYPE hook implementation is ${impl}, HOOK_IMPL is ${pinnedImpl}: no kHYPE report until they match`);
    const mid = await midRatio();
    log(`kHYPE pool ok · 1 kHYPE = ${mid.toFixed(5)} WHYPE · hook implementation ${impl}${pinnedImpl === impl ? ' (matches HOOK_IMPL)' : ''}`);
  }

  /** hypeRep: the HYPE report measured this round. Returns the kHYPE report, or throws (nothing gets posted). */
  async function report(hypeRep, hypeDepthAt) {
    // 1. hook unchanged
    const impl = await hookImpl();
    if (!pinnedImpl && !DRY) throw new Error(`HOOK_IMPL not set (live implementation ${impl}): kHYPE report not posted`);
    if (pinnedImpl && impl !== pinnedImpl) throw new Error(`kHYPE hook was upgraded (${impl}, pinned ${pinnedImpl}): kHYPE report not posted`);
    // 3. ratio, median over the window
    const now = Date.now();
    tag = await rpc('eth_blockNumber', []);
    try {
    const mid = await midRatio();
    if (!(mid >= MIN_RATIO && mid <= MAX_RATIO)) throw new Error(`kHYPE pool ratio ${mid.toFixed(4)} outside ${MIN_RATIO}-${MAX_RATIO}: report not posted`);
    while (ratios.length && now - ratios[0].at > RATIO_WINDOW_MIN * 60000) ratios.shift();   // pruned before the brake
    if (ratios.length) {
      const m0 = median(ratios.map(r => r.v));
      if (Math.abs(mid / m0 - 1) > MAX_JUMP) throw new Error(`kHYPE pool ratio jumped ${((mid / m0 - 1) * 100).toFixed(2)}% from the median: report not posted`);
    }
    // 2. the pool still sells
    const pts = await sellCurve(mid);
    if (!pts.length || pts[0].impact > MAX_SMALL_IMPACT_BPS) { curve = null; throw new Error('kHYPE pool refuses or overcharges a small sale: report not posted'); }
    const hypeUsd = Number(hypeRep.priceE8) / 1e8;
    const prefix = lim => { let a = 0; for (const p of pts) { if (p.impact > lim) break; a = p.amt; } return a; };
    // Bounty report (Saroka, 9 Dec): depth valued at the price the report posts, not the live pool ratio.
    const px = Math.min(1, mid, median([...ratios.map(r => r.v), mid]));
    // depth: each leg gets half of the band; average impact = half of the worst price -> kHYPE leg at b/4
    let bands = BANDS.map(b => {
      const kLeg = prefix(b / 4) * px * hypeUsd;
      return BigInt(Math.floor(Math.min(kLeg, hypeDepthAt(b / 2)) * 1e6));
    });
    for (let i = 1; i < 6; i++) if (bands[i] < bands[i - 1]) bands[i] = bands[i - 1];   // cumulative
    // Band clamp at the chunk point (bounty report, Saroka, 7 Dec; same fix as the HYPE keeper, 3 Dec): the engine reads
    // depthAt(CHUNK_BPS) by interpolating between the 200 and 500 bps bands, so a liquidity wall that only lands in the
    // 500 bps band would inflate the chunk. Cap bands[5] so the interpolated depth at CHUNK_BPS never exceeds the real
    // two-leg depth there: kHYPE leg at CHUNK_BPS/4 average impact, HYPE leg within CHUNK_BPS/2. Before the rolling minimum.
    {
      const kC = prefix(CHUNK_BPS / 4) * px * hypeUsd;
      const at = BigInt(Math.floor(Math.min(kC, hypeDepthAt(CHUNK_BPS / 2)) * 1e6));
      if (at >= bands[4]) { const cap = bands[4] + (at - bands[4]) * 300n / BigInt(CHUNK_BPS - 200); if (bands[5] > cap) bands[5] = cap; }
    }
    // Bounty report (Saroka, 7 Dec): check the minimum depth BEFORE the sample enters the rolling window, like the HYPE
    // keeper, so one bad tick is skipped instead of poisoning the next 30 minutes.
    if (bands[4] < BigInt(Math.round(MIN_DEPTH_USD * 1e6))) throw new Error(`kHYPE depth within 200 bps below $${MIN_DEPTH_USD}: report not posted`);
    ratios.push({ at: now, v: mid });
    const med = median(ratios.map(r => r.v));
    depths.push({ at: now, bands });
    while (depths.length && now - depths[0].at > DEPTH_WINDOW_MIN * 60000) depths.shift();
    bands = bands.map((_, i) => depths.reduce((m, d) => (d.bands[i] < m ? d.bands[i] : m), bands[i]));
    const span = now - ratios[0].at;
    if (ratios.length < MIN_SAMPLES || span < WARMUP_MIN * 60000) throw new Error(`kHYPE warming up (${ratios.length}/${MIN_SAMPLES} samples over ${Math.floor(span / 60000)}/${WARMUP_MIN} min): report not posted yet`);
    return { ...hypeRep, priceE8: BigInt(Math.round(hypeUsd * Math.min(1, med) * 1e8)), bidDepthUsdE6: bands.map(String),
      meta: { mid, median: med, samples: ratios.length } };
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
