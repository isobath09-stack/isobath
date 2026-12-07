// Copy of the site's radar module (index.html, __m.radar), run on the server so phones get the board instantly.
// Regenerate when the site's radar changes. Read-only: it only reads Elysium and DexScreener.
__m.radar = (() => {
// Elysium Liquidity Radar (7 Dec 2026): how much of a token you can really sell before its price falls 2%, 5% or 10%.
// Method: find the token's pools on DexScreener. Uniswap v4 pools: rebuild the pool key from its pool id (keccak match)
// and ask the v4 Quoter on Elysium what real sales of growing size would return. The price drop is the marginal price
// of the next token sold vs the best small fill, so the swap fee cancels out; the fee is shown on its own. Read-only.
const { ELYSIUM } = __m.config;
const { rpcBatch } = __m.rpcfast;
const { keccak256 } = __m.evm;
const { esc, usd, short } = __m.fmt;

const DS = 'https://api.dexscreener.com/token-pairs/v1/elysium/';
const QUOTER = '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5', STATE_VIEW = '0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE';
const WHYPE = ELYSIUM.WHYPE.toLowerCase(), USDC = ELYSIUM.USDC.toLowerCase(), ZERO = '0x' + '0'.repeat(40);
// Hooks of the launchpads and DEXes on the shared v4 PoolManager (Bitquery's Elysium launchpad page; nest's AVRHook).
const HOOKS = [ZERO, '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', '0xe0def4221b9840a610d4e7d55812a79a6431a8ec', '0x8129bab872318a64b0e6212c6c491feed06c3de3'];
const FEES = [0x800000, 0, 100, 250, 500, 1000, 2500, 3000, 5000, 10000];
const SPACINGS = [1, 10, 50, 60, 100, 200];
const BANDS = [200, 500, 1000];                 // price drop in bps
const SEEDS = [
  { addr: '0xadaab8e4c0048d230dd67c9db920f23c7bf8eb43', sym: 'ISOB' },
  { addr: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327', sym: 'MONTRA' },
  { addr: '0x248888d396a546a69a188f3deb476964e581e9d0', sym: 'kHYPE' },
];
const MAX_TOKENS = 12;

const w = v => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0');
const big = h => (h && h !== '0x' ? BigInt(h.slice(0, 66)) : null);
const SEL_QUOTE = keccak256('quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))').slice(0, 10);
const SEL_SLOT0 = keccak256('getSlot0(bytes32)').slice(0, 10);
const isAddr = a => /^0x[0-9a-fA-F]{40}$/.test(a || '');

const R = { rows: new Map(), order: [], busy: false, at: 0, err: '', done: 0, total: 0, focus: null, cachedAt: 0 };
// The last board this browser measured (up to 30 minutes old) shows at once, then live numbers replace it.
const CACHE = 'isobath.radar.v3';
const SERVER = (__m.config.CLOCK_URL || '').replace(/\/$/, '') + '/radar.json';
try {
  const c = JSON.parse(localStorage.getItem(CACHE) || 'null');
  if (c && Date.now() - c.at < 1800000) { R.order = c.order || []; for (const r of c.rows || []) R.rows.set(r.addr, r); R.cachedAt = c.at; }
} catch {}
const keyCache = new Map();   // pool id -> key words or null

function findKey(poolId, a, b) {
  if (keyCache.has(poolId)) return keyCache.get(poolId);
  const ids = poolId.toLowerCase(), cands = new Set([a, b]);
  if (a === WHYPE || b === WHYPE) cands.add(ZERO);   // native HYPE pools are listed with WHYPE
  const list = [...cands];
  for (const x of list) for (const y of list) {
    if (x === y || BigInt(x) >= BigInt(y)) continue;
    if (x !== a && y !== a) continue;   // the token itself is always one side of its pool
    for (const hk of HOOKS) for (const fee of FEES) for (const ts of SPACINGS) {
      const words = w(x) + w(y) + w(fee) + w(ts) + w(hk);
      if (keccak256('0x' + words) === ids) { const k = { words, c0: x, c1: y, hook: hk, fee }; keyCache.set(poolId, k); return k; }
    }
  }
  keyCache.set(poolId, null); return null;
}

// Elysium's public RPC may refuse JSON-RPC batches: then each call goes on its own (a few at a time), like the rest of the site.
let batchOk = true;
function classify(x, out, i) {
  if (x && x.result != null && !x.error) out[i] = x.result;
  else if (x && x.error && (x.error.code === 3 || /revert/i.test(x.error.message || ''))) out[i] = null;   // the pool refused it
}
const gate = { busy: 0, wait: [], pauseUntil: 0 };
async function post(body) {
  while (gate.busy >= 3) await new Promise(r => gate.wait.push(r));
  gate.busy++;
  try {
    const pause = gate.pauseUntil - Date.now(); if (pause > 0) await new Promise(r => setTimeout(r, pause));
    const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify(body) });
    if (r.status === 429) { gate.pauseUntil = Date.now() + 1500; throw new Error('rate limit'); }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    // Elysium's public RPC (Conduit) answers a rate limit inside the JSON: slow every request down for a few seconds
    if ((Array.isArray(j) ? j : [j]).some(x => /rate limit/i.test(x?.error?.message || ''))) gate.pauseUntil = Date.now() + 4000;
    return j;
  } finally { gate.busy--; gate.wait.shift()?.(); }
}
async function callBatch(calls) {
  // [{to,data}] -> results; null = the call reverted (the pool cannot fill it). Throws if Elysium cannot be read.
  const out = new Array(calls.length).fill(undefined);
  let why = '';
  const req = i => ({ jsonrpc: '2.0', id: i, method: 'eth_call', params: [calls[i], 'latest'] });
  for (let attempt = 0; attempt < 8 && out.some(v => v === undefined); attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, Math.min(8000, 800 * 2 ** attempt)));
    const todo = out.map((v, i) => v === undefined ? i : -1).filter(i => i >= 0);
    if (batchOk) {
      for (let s0 = 0; s0 < todo.length; s0 += 10) {
        const part = todo.slice(s0, s0 + 10);
        try {
          const j = await post(part.map(req));
          if (Array.isArray(j)) { for (const x of j) if (part.includes(x.id)) { classify(x, out, x.id); if (x.error && out[x.id] === undefined) why = x.error.message || why; } }
          else { batchOk = false; break; }   // the node answered a batch with a single error: no batches from now on
        } catch (e) { why = e.message || why; }
      }
    }
    if (!batchOk) {
      const left = out.map((v, i) => v === undefined ? i : -1).filter(i => i >= 0);
      for (let s0 = 0; s0 < left.length; s0 += 4) {
        await Promise.all(left.slice(s0, s0 + 4).map(async i => { try { const x = await post(req(i)); classify(x, out, i); if (x?.error && out[i] === undefined) why = x.error.message || why; } catch (e) { why = e.message || why; } }));
      }
    }
  }
  if (out.some(v => v === undefined)) throw new Error('Elysium unreachable: ' + String(why).slice(0, 80));
  return out;
}

// A pool whose hook is not in our list: read its real key from the PoolManager's Initialize event (indexed by pool id).
const POOL_MANAGER = '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1';
const TOPIC_INIT = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438';
async function keyFromLogs(poolId, addr) {
  const id = poolId.toLowerCase();
  if (keyCache.get(id)) return keyCache.get(id);
  try {
    const j = await post({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: POOL_MANAGER, fromBlock: '0x0', toBlock: 'latest', topics: [TOPIC_INIT, id] }] });
    const l = Array.isArray(j?.result) ? j.result[0] : null; if (!l) return null;
    const c0 = '0x' + l.topics[2].slice(26).toLowerCase(), c1 = '0x' + l.topics[3].slice(26).toLowerCase(), d = l.data.slice(2);
    const fee = Number(BigInt('0x' + d.slice(0, 64))), ts = Number(BigInt.asIntN(256, BigInt('0x' + d.slice(64, 128)))), hook = '0x' + d.slice(128 + 24, 192).toLowerCase();
    if (c0 !== addr && c1 !== addr) return null;
    const words = w(c0) + w(c1) + w(fee) + w(ts) + w(hook);
    if (keccak256('0x' + words) !== id) return null;   // never trust a key that does not hash to the pool id
    const k = { words, c0, c1, hook, fee }; keyCache.set(id, k); return k;
  } catch { return null; }
}

async function pairsOf(addr) {
  const r = await fetch(DS + addr, { signal: AbortSignal.timeout(12000) }).catch(() => { throw new Error('DexScreener unreachable'); });
  if (!r.ok) throw new Error('DexScreener ' + r.status);
  const j = await r.json(); return Array.isArray(j) ? j : (j.pairs || []);
}
const tokUsd = (p, addr) => {
  const base = p.baseToken?.address?.toLowerCase() === addr, pu = Number(p.priceUsd), pn = Number(p.priceNative);
  return base ? pu : (pu > 0 && pn > 0 ? pu / pn : NaN);
};

// Measure one pool: how much of the token (in USD) can be sold into it before its price there falls 2%, 5%, 10%.
// The price drop is read from the pool itself: the marginal price of the next unit sold (difference between two quotes),
// compared with the price of a tiny sale. That already includes the swap fee on both sides, so the fee cancels out.
async function measurePool(key, poolId, me0, d, priceUsd) {
  const q1 = a => ({ to: QUOTER, data: SEL_QUOTE + w(0x20) + key.words + w(me0 ? 1 : 0) + w(a) + w(0x100) + w(0) });
  const amtOf = u => BigInt(Math.max(1, Math.round(u / priceUsd * 10 ** Math.min(d, 18)))) * 10n ** BigInt(Math.max(0, d - 18));
  const s0r = await callBatch([{ to: STATE_VIEW, data: SEL_SLOT0 + poolId.slice(2) }]);
  const sqRaw = big(s0r[0]); if (!sqRaw) return null;
  const sq = Number(sqRaw) / 2 ** 96, mid = me0 ? sq * sq : 1 / (sq * sq);   // raw out per raw in, before fee
  async function quoteAll(usds) {
    const out = await callBatch(usds.map(u => q1(amtOf(u))));
    return usds.map((u, i) => { const o = big(out[i]); return o == null || o === 0n ? null : { usd: u, amt: Number(amtOf(u)), out: Number(o) }; });
  }
  // 1. coarse pass: $0.50 to ~$5M, 1.6x apart, in chunks, stopping once the price has fallen more than 10%
  const sizes = []; for (let u = 0.5; u < 5e6 && sizes.length < 36; u *= 1.6) sizes.push(u);
  const pts = [];
  let failAt = null;   // smallest size the pool refused: its liquidity ends before that
  for (let s0 = 0; s0 < sizes.length; s0 += 12) {
    const chunk = sizes.slice(s0, s0 + 12), got = await quoteAll(chunk);
    let end = false;
    for (let j = 0; j < got.length; j++) { if (ended(pts, got[j])) { end = true; failAt = chunk[j]; break; } pts.push(got[j]); }
    if (end || pts.length < 2) break;
    if (dropAt(pts, pts.length - 1) > BANDS[BANDS.length - 1] / 1e4) break;
  }
  // The pool ran out of liquidity: find where, within about 1%, so a range that ends at -6% is measured up to -6%.
  for (let round = 0; failAt && pts.length && round < 2; round++) {
    const lo = pts[pts.length - 1].usd, hi = failAt, mid8 = []; for (let k = 1; k <= 8; k++) mid8.push(lo * (hi / lo) ** (k / 9));
    const got = await quoteAll(mid8);
    let hit = false;
    for (let j = 0; j < got.length; j++) { if (ended(pts, got[j])) { failAt = mid8[j]; hit = true; break; } pts.push(got[j]); }
    if (!hit) break;
  }
  if (pts.length < 2) return { fee: pts.length ? Math.max(0, 1 - pts[0].out / pts[0].amt / mid) : null, bands: [0, 0, 0], capped: false, filled: pts.length };
  const fee = Math.max(0, 1 - pts[0].out / pts[0].amt / mid);
  // 2. refine each band edge: 4 extra quotes inside the step where the drop crosses the band
  const extra = [];
  for (const b of BANDS) {
    const i = pts.findIndex((_, k) => k > 0 && dropAt(pts, k) > b / 1e4);
    if (i > 0) { const lo = pts[i - 1].usd, hi = pts[i].usd; for (let k = 1; k <= 4; k++) extra.push(lo * (hi / lo) ** (k / 5)); }
  }
  if (extra.length) { for (const g of await quoteAll([...new Set(extra)])) if (g) pts.push(g); pts.sort((x, y) => x.usd - y.usd); }
  // A step where the next tokens fetch almost nothing (drop above 50%) is the end of the pool's liquidity: cut the curve there.
  let cliff = null;
  for (let k = 1; k < pts.length; k++) if (dropAt(pts, k) > 0.5) { cliff = k; break; }
  if (cliff != null) { pts.length = cliff; if (!failAt) failAt = pts[cliff - 1].usd * 1.6; }
  // The drop measured on a step is the price in the middle of that step: place it there, then interpolate to the band.
  const mids = []; for (let k = 1; k < pts.length; k++) mids.push({ usd: (pts[k - 1].usd + pts[k].usd) / 2, drop: dropAt(pts, k) });
  const bands = BANDS.map(b => {
    const t = b / 1e4;
    for (let k = 0; k < mids.length; k++) {
      if (mids[k].drop <= t) continue;
      if (k === 0) return 0;
      const a = mids[k - 1], c = mids[k];
      return a.usd + (c.usd - a.usd) * Math.max(0, Math.min(1, (t - a.drop) / (c.drop - a.drop || 1)));
    }
    return pts[pts.length - 1].usd;   // never fell that far: everything the pool can take
  });
  const last = pts[pts.length - 1].usd, capped = pts.length >= 2 && dropAt(pts, pts.length - 1) <= BANDS[BANDS.length - 1] / 1e4 && last >= sizes[sizes.length - 1] * 0.99;
  const dry = failAt && bands[BANDS.length - 1] === last ? dropAt(pts, pts.length - 1) : null;   // the pool runs out of liquidity here
  return { fee, bands, capped, filled: pts.length, dry };
}
// The pool's liquidity has ended at point g: the quote reverted, or the extra tokens of this step fetched almost nothing
// (v4 fills what it can instead of reverting once a range runs out).
function ended(pts, g) {
  if (!g) return true;
  if (pts.length < 1) return false;
  return dropAt([...pts, g], pts.length) > 0.5;
}
// Price drop after selling up to point k: marginal fill of the last step vs the fill of the first (tiny) sale.
function dropAt(pts, k) {
  const a = pts[k - 1], b = pts[k], marg = (b.out - a.out) / (b.amt - a.amt);
  let first = 0; for (let i = 0; i < Math.min(4, pts.length); i++) first = Math.max(first, pts[i].out / pts[i].amt);
  return first > 0 ? Math.max(0, 1 - marg / first) : 1;
}

// Concentrated-liquidity pools with their own address (Uniswap v3 and its forks on Elysium: Ramses, Aero Slipstream).
// No quoter needed: read the pool's liquidity tick by tick in the direction of the sale and add up exactly how many
// tokens move the price down 2%, 5% and 10%, plus the pool fee. Any read that fails means "not supported", never a guess.
const V3 = { liquidity: '0x1a686502', slot0: '0x3850c7bd', tickSpacing: '0xd0c93a7c', fee: '0xddca3f43', token0: '0x0dfe1681', bitmap: '0x5339c296', ticks: '0xf30dba93' };
const sw = (h, i) => BigInt.asIntN(256, BigInt('0x' + (h.slice(2 + i * 64, 66 + i * 64) || '0')));
const uw = (h, i) => BigInt('0x' + (h.slice(2 + i * 64, 66 + i * 64) || '0'));
async function measureV3(pool, addr, d, priceUsd) {
  const [L0, s0, tsR, feeR, t0R] = await callBatch([V3.liquidity, V3.slot0, V3.tickSpacing, V3.fee, V3.token0].map(x => ({ to: pool, data: x })));
  if ([L0, s0, tsR, t0R].some(r => !r || r.length < 66)) return null;   // not a concentrated-liquidity pool (or not a contract)
  const ts = Number(sw(tsR, 0)), tick = Number(sw(s0, 1)), sq = Number(uw(s0, 0)) / 2 ** 96, fee = feeR ? Number(uw(feeR, 0)) / 1e6 : 0;
  if (!(ts > 0) || !(sq > 0) || !(fee < 0.5)) return null;
  const sellIs0 = ('0x' + t0R.slice(-40)).toLowerCase() === addr;
  // selling token0 moves sqrtP down, selling token1 moves it up; the token's own price has fallen by b at:
  const target = b => sellIs0 ? sq * Math.sqrt(1 - b) : sq / Math.sqrt(1 - b);
  const far = target(BANDS[BANDS.length - 1] / 1e4), farTick = Math.floor(2 * Math.log(far) / Math.log(1.0001));
  const comp = Math.floor(tick / ts), endComp = Math.floor(farTick / ts);
  const words = []; for (let wd = Math.min(comp, endComp) >> 8; wd <= Math.max(comp, endComp + 1) >> 8; wd++) words.push(wd);
  if (words.length > 40) return null;
  const bms = await callBatch(words.map(wd => ({ to: pool, data: V3.bitmap + w(wd) })));
  const ticks = [];
  words.forEach((wd, i) => {
    const bm = bms[i] ? BigInt(bms[i].slice(0, 66)) : 0n; if (!bm) return;
    for (let bit = 0; bit < 256; bit++) if ((bm >> BigInt(bit)) & 1n) {
      const c = wd * 256 + bit;
      if (sellIs0 ? (c <= comp && c >= endComp) : (c > comp && c <= endComp + 1)) ticks.push(c * ts);
    }
  });
  if (ticks.length > 400) return null;
  ticks.sort((x, y) => sellIs0 ? y - x : x - y);
  const nets = ticks.length ? await callBatch(ticks.map(t => ({ to: pool, data: V3.ticks + w(t) }))) : [];
  if (nets.some(n => !n || n.length < 130)) return null;
  // segments of the walk: from the current price to each crossed tick, each with its own liquidity
  const segs = [];
  let L = Number(uw(L0, 0)), cur = sq;
  for (let i = 0; i <= ticks.length; i++) {
    const edge = i < ticks.length ? Math.pow(1.0001, ticks[i] / 2) : far;
    const to = sellIs0 ? Math.max(edge, far) : Math.min(edge, far);
    segs.push({ from: cur, to, L }); cur = to;
    if (to === far) break;
    L += sellIs0 ? -Number(sw(nets[i], 1)) : Number(sw(nets[i], 1));   // crossing down leaves a range, crossing up enters one
    if (L < 0) L = 0;
  }
  const tokIn = (L_, a, b) => sellIs0 ? L_ * (1 / b - 1 / a) : L_ * (b - a);
  const usdOf = x => x / (1 - fee) / 10 ** d * priceUsd;
  const bands = BANDS.map(b => {
    const tgt = target(b / 1e4); let tok = 0;
    for (const sg of segs) {
      const inside = sellIs0 ? tgt >= sg.to : tgt <= sg.to;
      if (inside) return usdOf(tok + tokIn(sg.L, sg.from, tgt));
      tok += tokIn(sg.L, sg.from, sg.to);
    }
    return usdOf(tok);
  });
  // the first stretch with no liquidity at all: past it the price can fall freely
  const z = segs.find(sg => sg.L === 0), dryAt = z ? (sellIs0 ? 1 - (z.from / sq) ** 2 : 1 - (sq / z.from) ** 2) : null;
  return { fee, bands, capped: false, filled: 2, dry: dryAt != null && dryAt < BANDS[BANDS.length - 1] / 1e4 ? dryAt : null };
}

// Measure one token across its deepest supported pools (v4, v3 and forks; up to 3, summed): returns a row, never throws.
async function measure(addr, hintSym) {
  const row = { addr, sym: hintSym || short(addr), name: '', priceUsd: NaN, liqUsd: 0, fee: null, bands: null, pool: null, via: '', note: '', at: Date.now(), others: [] };
  try {
    const pairs = (await pairsOf(addr)).filter(p => p.chainId === 'elysium');
    if (!pairs.length) { row.note = 'No Elysium pool found for this token.'; return row; }
    const me = pairs.find(p => p.baseToken?.address?.toLowerCase() === addr)?.baseToken || pairs[0].quoteToken;
    if (me?.symbol) row.sym = me.symbol; if (me?.name) row.name = me.name;
    row.liqUsd = pairs.reduce((s, p) => s + (Number(p.liquidity?.usd) || 0), 0);
    row.others = [...new Set(pairs.flatMap(p => [p.baseToken?.address, p.quoteToken?.address]).filter(isAddr).map(a => a.toLowerCase()))];
    const seenPool = new Set();
    const v4 = pairs.filter(p => /^0x[0-9a-fA-F]{64}$|^0x[0-9a-fA-F]{40}$/.test(p.pairAddress || '') && isAddr(p.baseToken?.address) && isAddr(p.quoteToken?.address)
      && !seenPool.has(p.pairAddress.toLowerCase()) && seenPool.add(p.pairAddress.toLowerCase())).sort((x, y) => (Number(y.liquidity?.usd) || 0) - (Number(x.liquidity?.usd) || 0));
    const picks = [];
    for (const p of v4.filter(p => (Number(p.liquidity?.usd) || 0) >= 1000).slice(0, 6)) {
      const other = (p.baseToken.address.toLowerCase() === addr ? p.quoteToken : p.baseToken).address.toLowerCase();
      const key = p.pairAddress.length === 66 ? (findKey(p.pairAddress, addr, other) || await keyFromLogs(p.pairAddress, addr)) : 'v3';
      if (key) picks.push({ p, key }); if (picks.length >= 2) break;
    }
    row.priceUsd = tokUsd(picks[0]?.p || pairs[0], addr);
    if (!picks.length) { row.note = 'Pool type not supported yet.'; return row; }
    if (!(row.priceUsd > 0)) { row.note = 'No price for this token.'; return row; }
    const decR = await callBatch([{ to: addr, data: '0x313ce567' }]);
    const d = Number(big(decR[0]) ?? 18n);
    const res = await Promise.all(picks.map(({ p, key }) => key === 'v3' ? measureV3(p.pairAddress.toLowerCase(), addr, d, row.priceUsd).catch(() => null)
      : measurePool(key, p.pairAddress, key.c0 === addr || (addr === WHYPE && key.c0 === ZERO), d, row.priceUsd)));
    // Plausibility check against the pool's own TVL: any pool holding liquidity around its price can take at least ~0.5% of
    // its TVL before falling 10%. Far less means a hook prices our test sales differently from real swaps (e.g. a dynamic
    // fee on the Quoter): that pool is left out rather than shown with wrong numbers.
    let odd = 0;
    const ok = picks.map((x, i) => ({ ...x, r: res[i] })).filter(x => {
      if (!x.r || x.r.filled < 2) return false;
      const tvl = Number(x.p.liquidity?.usd) || 0;
      if (tvl >= 5000 && !x.r.dry && x.r.bands[2] < tvl * 0.005) { odd++; return false; }
      return true;
    });
    if (!ok.length && odd) { row.note = 'This pool prices test sales differently from real swaps (custom hook): not measured, to avoid wrong numbers.'; return row; }
    if (!ok.length) { row.note = picks.every(x => x.key === 'v3') ? 'Pool type not supported yet.' : 'The pool would not quote a sale right now.'; return row; }
    row.pool = ok[0].p.pairAddress; row.fee = ok[0].r.fee;
    row.bands = BANDS.map((_, i) => ok.reduce((s, x) => s + x.r.bands[i], 0));   // a seller can split across pools
    row.capped = ok.some(x => x.r.capped);
    const dry = ok.filter(x => x.r.dry != null).map(x => x.r.dry);
    row.via = ok.length === 1 ? `${ok[0].p.dexId || 'v4'} · ${ok[0].p.baseToken.symbol}/${ok[0].p.quoteToken.symbol}` : `${ok.length} pools · deepest ${ok[0].p.baseToken.symbol}/${ok[0].p.quoteToken.symbol}`;
    if (dry.length === ok.length) row.via += ` · runs dry at −${(Math.max(...dry) * 100).toFixed(1)}%`;
  } catch (e) { row.readError = true; row.note = /DexScreener/.test(e.message) ? 'Could not reach DexScreener. Retrying soon.' : /rate limit/i.test(e.message) ? 'Elysium\'s public RPC is busy right now. Retrying soon.' : 'Could not read Elysium right now. Retrying soon.'; }
  return row;
}

async function loadRadar(onUpdate = () => {}, extra = null) {
  if (!R.order.length) R.order = SEEDS.map(s => s.addr);
  if (extra && isAddr(extra)) { extra = extra.toLowerCase(); R.focus = extra; if (!R.order.includes(extra)) R.order.unshift(extra); }
  if (R.busy) { if (extra) R.pending = extra; return; }
  if (!extra && Date.now() - R.at < 110000 && R.rows.size) return;
  R.busy = true; R.err = ''; R.checking = extra || null;
  try {
    // The board is measured every 5 minutes on Isobath's server: fetch it (instant on phones). Only a pasted token, or a
    // board the server cannot give, is measured here in the browser.
    if (!extra || !R.at) {
      const srv = await fetch(SERVER, { signal: AbortSignal.timeout(8000) }).then(r => r.ok ? r.json() : null).catch(() => null);
      if (srv && Array.isArray(srv.rows) && Date.now() - srv.at < 20 * 60000) {
        for (const r of srv.rows) if (isAddr(r.addr) && (r.bands || !R.rows.get(r.addr)?.bands)) R.rows.set(r.addr, r);
        R.order = [...new Set([...(srv.order || []).filter(isAddr), ...R.order])]; R.at = srv.at; R.cachedAt = 0;
        try { localStorage.setItem(CACHE, JSON.stringify({ at: R.at, order: R.order, rows: [...R.rows.values()].filter(r => r.bands) })); } catch {}
        onUpdate();
        if (!extra || (R.rows.get(extra)?.bands && Date.now() - srv.at < 600000)) return;
      }
    }
    const queue = extra && R.at ? [extra] : [...R.order];
    R.total = queue.length; R.done = 0;
    let next = 0;
    const worker = async () => {
      while (next < queue.length && next < MAX_TOKENS) {
        const a = queue[next++], seed = SEEDS.find(s => s.addr === a);
        const row = await measure(a, seed?.sym || R.rows.get(a)?.sym), prev = R.rows.get(a);
        R.rows.set(a, row.readError && prev?.bands ? prev : row); R.done++;
        // grow the list with the tokens these pools trade against (KNTQ and friends), never USDC or WHYPE
        if (!extra || !R.at) for (const o of row.others) if (o !== a && o !== USDC && o !== WHYPE && o !== ZERO && !R.order.includes(o) && R.order.length < MAX_TOKENS) { R.order.push(o); queue.push(o); R.total = queue.length; }
        onUpdate();
      }
    };
    await Promise.all([worker(), worker()]);
    // tokens that hit a busy RPC get one more try after a short pause
    const again = [...R.rows.values()].filter(r => r.readError && !r.bands).map(r => r.addr);
    if (again.length) {
      await new Promise(r => setTimeout(r, 6000));
      for (const a of again) { const row = await measure(a, R.rows.get(a)?.sym); if (!row.readError || !R.rows.get(a)?.bands) R.rows.set(a, row); onUpdate(); }
    }
    R.at = Date.now();
    try { localStorage.setItem(CACHE, JSON.stringify({ at: R.at, order: R.order, rows: [...R.rows.values()].filter(r => r.bands) })); } catch {}
  } catch { R.err = 'Could not load the radar right now. Retrying in a minute.'; }
  finally {
    R.busy = false; R.checking = null; onUpdate();
    // a token pasted while the board was still measuring: check it now
    if (R.pending) { const x = R.pending; R.pending = null; if (!R.rows.get(x)?.bands || Date.now() - R.rows.get(x).at > 110000) loadRadar(onUpdate, x); }
  }
}

const grade = r => !r.bands ? ['—', 'faint'] : r.bands[1] >= 50000 ? ['Deep', 'ok'] : r.bands[1] >= 10000 ? ['Solid', 'ok'] : r.bands[1] >= 2000 ? ['Thin', 'warn'] : ['Fragile', 'liq'];
const cell = v => v == null ? '<span class="faint">—</span>' : v === 0 ? '<span class="liq">$0</span>' : usd(v);

function radarView() {
  const rows = [...R.rows.values()].sort((a, b) => (b.bands?.[1] ?? -1) - (a.bands?.[1] ?? -1) || b.liqUsd - a.liqUsd);
  const f = R.focus && R.rows.get(R.focus);
  const share = R.focus ? `${location.origin}${location.pathname}#radar-${R.focus}` : '';
  const checkingNow = R.busy && R.checking && R.checking === R.focus;
  const focusBox = checkingNow ? `<div class="panel" style="margin:0 0 18px;padding:18px 20px"><p style="margin:0">Measuring ${esc(f?.sym || short(R.focus))} with real quotes on Elysium… this takes up to a minute.</p></div>` : f ? `<div class="panel" style="margin:0 0 18px;padding:18px 20px"><h2 style="margin:0 0 6px;font-size:20px">${esc(f.sym)} ${f.name && f.name !== f.sym ? `<span class="faint" style="font-weight:400;font-size:14px">${esc(f.name)}</span>` : ''}</h2>
      ${f.bands ? `<p style="margin:0 0 10px">You can sell about <b>${usd(f.bands[0])}</b> of ${esc(f.sym)} before the price falls 2%, <b>${usd(f.bands[1])}</b> before it falls 5%, and <b>${usd(f.bands[2])}</b> before it falls 10%. ${grade(f)[0] === 'Fragile' ? 'That is fragile: a single seller can move this price a lot.' : ''}</p>` : `<p style="margin:0 0 10px">${esc(f.note || 'Measuring…')}</p>`}
      <p class="note" style="margin:0">Share this check: <span class="n">${esc(share)}</span> <button class="btn" data-radar-copy="${esc(share)}">Copy link</button></p></div>` : '';
  const body = rows.map(r => { const [g, gc] = grade(r); return `<tr${r.addr === R.focus ? ' style="outline:2px solid var(--bid)"' : ''}>
      <td><b>${esc(r.sym)}</b><br><a class="n faint" href="${ELYSIUM.explorer}/token/${r.addr}" target="_blank" rel="noopener">${short(r.addr)}</a></td>
      <td class="num">${r.bands ? cell(r.bands[0]) : '—'}</td><td class="num">${r.bands ? cell(r.bands[1]) : '—'}</td><td class="num">${r.bands ? cell(r.bands[2]) + (r.capped ? '+' : '') : '—'}</td>
      <td><span class="${gc}">${g}</span></td>
      <td class="num">${r.fee != null ? (r.fee * 100).toFixed(2) + '%' : '—'}</td>
      <td class="num faint">${r.liqUsd ? usd(r.liqUsd) : '—'}</td>
      <td class="faint" style="font-size:13px">${r.bands ? esc(r.via) : esc(r.note)}</td></tr>`; }).join('');
  // phones: one card per token, the three numbers side by side
  const cards = rows.map(r => { const [g, gc] = grade(r); return `<div class="rc"${r.addr === R.focus ? ' style="outline:2px solid var(--bid)"' : ''}>
      <div class="rc-top"><b>${esc(r.sym)}</b><span class="${gc}">${r.bands ? g : ''}</span></div>
      ${r.bands ? `<div class="rc-nums"><div><small>before −2%</small>${cell(r.bands[0])}</div><div><small>−5%</small>${cell(r.bands[1])}</div><div><small>−10%</small>${cell(r.bands[2])}${r.capped ? '+' : ''}</div></div>
      <div class="rc-foot faint">fee ${r.fee != null ? (r.fee * 100).toFixed(2) + '%' : '—'} · ${esc(r.via)}</div>` : `<div class="rc-foot faint">${esc(r.note || 'Measuring…')}</div>`}
    </div>`; }).join('');
  const progress = R.busy ? `<p class="faint">${R.cachedAt && !R.at ? `Showing the board from ${Math.max(1, Math.round((Date.now() - R.cachedAt) / 60000))} min ago while it updates. ` : ''}Measuring ${R.done} of ${R.total} tokens with real quotes on Elysium…</p>` : R.at ? `<p class="faint">Measured ${Math.max(0, Math.round((Date.now() - R.at) / 1000))} s ago. Refreshes every 2 minutes while this page is open.</p>` : '';
  return `<div class="wrap">
    <h1 style="margin-bottom:12px">Elysium Liquidity Radar</h1>
    <p class="lede2">Price and volume don't tell you if you can get out. This does: how much of each token you can really sell on Elysium before its price drops, measured live.</p>
    <form id="radarform" class="panel" style="padding:14px 18px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 18px">
      <label for="radaraddr" style="font-weight:600">Check any Elysium token</label>
      <input id="radaraddr" class="n" placeholder="0x… token address" autocomplete="off" spellcheck="false" style="flex:1;min-width:240px" value="${esc(R.focus || '')}">
      <button class="btn solid" type="submit">Check depth</button>
    </form>
    ${focusBox}${R.err ? `<p class="liq">${esc(R.err)}</p>` : ''}${progress}
    <p class="rc-legend">How many dollars of each token you can sell before its price drops 2%, 5% or 10%. More is safer.</p>
    <div class="rc-list">${cards || '<p class="faint">Measuring…</p>'}</div>
    <div class="panel rc-table"><div class="scroll"><table>
      <thead><tr><th>Token</th><th class="num">Sellable before −2%</th><th class="num">before −5%</th><th class="num">before −10%</th><th>Depth</th><th class="num">Swap fee</th><th class="num">Pool TVL</th><th>Pool</th></tr></thead>
      <tbody>${body || '<tr><td colspan="8" class="faint">Measuring…</td></tr>'}</tbody></table></div></div>
    <details class="panel" style="margin-top:18px;padding:18px 20px"><summary style="cursor:pointer;font-size:18px">How it's measured</summary><div style="margin-top:10px">
      <p style="margin:0 0 8px">For each token we take its two deepest pools on Elysium (found through DexScreener). Uniswap v4 pools, where the launchpads live: we ask the on-chain Quoter what sales of growing size would really return, from 50 cents up to about $5M. Uniswap v3 pools and their forks: we read the pool's liquidity tick by tick. The swap fee is measured on a tiny sale and taken out, so the bands show how far the price itself moves. The price drop is read from the pool itself: the price of the next token sold, compared with the price of a tiny sale. When a token has several pools, they are added up, because a seller can split the sale.</p>
      <p style="margin:0 0 8px">Depth: <span class="ok">Deep</span> $50K+ before −5% · <span class="ok">Solid</span> $10K+ · <span class="warn">Thin</span> $2K+ · <span class="liq">Fragile</span> below. Pool TVL is DexScreener's total across the token's pools: a big TVL spread over a wide range can still be thin near the price.</p>
      <p style="margin:0">HYPE trades mostly on Hyperliquid's order book: see the <a href="#liquidity">Liquidity board</a>. New collateral on Isobath only comes from tokens this radar shows as deep. Read-only: nothing is signed, no wallet needed.</p></div></details>
  </div>`;
}

function radarFocus(a) { R.focus = isAddr(a) ? a.toLowerCase() : null; }

return { loadRadar, radarView, radarFocus, radarState: () => R };
})();
