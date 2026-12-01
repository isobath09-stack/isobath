// Isobath depth clock: samples Hyperliquid order-book depth for the most traded perps every 5 minutes
// and serves the history as JSON for useisobath.xyz/#liquidity.
// Read-only: it only calls Hyperliquid's public info API. No keys, no wallet, no chain writes.
// Runs as its own Railway service, separate from the keeper. Node 18+ (built-in fetch), no dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const HL = process.env.HL_URL || 'https://api.hyperliquid.xyz/info';
const TOP = 40, EVERY_MS = 5 * 60 * 1000, KEEP_MS = 7 * 24 * 3600 * 1000;
const DATA_DIR = process.env.DATA_DIR || './data';
const FILE = path.join(DATA_DIR, 'samples.json');
const PORT = +process.env.PORT || 8080;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- storage: { t: ms, d: { COIN: bidsWithin1pctUsd } }[] ---------- */
let samples = [];
try { fs.mkdirSync(DATA_DIR, { recursive: true }); samples = JSON.parse(fs.readFileSync(FILE, 'utf8')); log(`loaded ${samples.length} samples`); }
catch { log('no saved samples yet, starting fresh'); }
function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(samples)); fs.renameSync(tmp, FILE);
}

/* ---------- Hyperliquid reads (same maths as the site) ---------- */
async function info(body) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      if (r.status === 429) throw new Error('rate limit');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (i >= 2) throw e; await sleep(1500 * (i + 1)); }
  }
}
const side = a => (a || []).map(l => ({ px: +l.px, sz: +l.sz }));
async function book(coin, nSigFigs) {
  const r = await info(nSigFigs ? { type: 'l2Book', coin, nSigFigs } : { type: 'l2Book', coin });
  return { bids: side(r.levels?.[0]), asks: side(r.levels?.[1]) };
}
function merge(fine, coarse) {
  const lastBid = fine.bids.at(-1)?.px ?? Infinity, lastAsk = fine.asks.at(-1)?.px ?? -Infinity;
  return { bids: [...fine.bids, ...coarse.bids.filter(l => l.px < lastBid)], asks: [...fine.asks, ...coarse.asks.filter(l => l.px > lastAsk)] };
}
function bidsWithin(b, bps) {
  if (!b.bids[0] || !b.asks[0]) return null;
  const mid = (b.bids[0].px + b.asks[0].px) / 2, lim = mid * (1 - bps / 1e4);
  let usd = 0; for (const l of b.bids) { if (l.px < lim) break; usd += l.px * l.sz; }
  return usd;
}

async function sample() {
  const [meta, ctxs] = await info({ type: 'metaAndAssetCtxs' });
  const coins = meta.universe.map((u, i) => ({ coin: u.name, vol: +(ctxs[i]?.dayNtlVlm || 0), mid: +(ctxs[i]?.midPx || 0) }))
    .filter(c => c.mid && c.vol && !meta.universe.find(u => u.name === c.coin)?.isDelisted)
    .sort((a, b) => b.vol - a.vol).slice(0, TOP);
  const d = {};
  for (const c of coins) {
    try {
      const f = await book(c.coin); await sleep(120);
      const k4 = await book(c.coin, 4); await sleep(120);
      const k3 = await book(c.coin, 3); await sleep(120);
      const v = bidsWithin(merge(merge(f, k4), k3), 100);
      if (v != null) d[c.coin] = Math.round(v);
    } catch (e) { log('skip', c.coin, e.message); }
  }
  const now = Date.now();
  samples.push({ t: now, d });
  samples = samples.filter(s => now - s.t <= KEEP_MS);
  save(); cache = null;
  log(`sampled ${Object.keys(d).length} coins, ${samples.length} samples kept`);
}

/* ---------- summary served to the site ---------- */
let cache = null;
function summary() {
  if (cache && Date.now() - cache.at < 60000) return cache.body;
  const now = Date.now(), last = samples.at(-1), coins = {};
  const names = new Set(samples.flatMap(s => Object.keys(s.d)));
  for (const c of names) {
    let s24 = 0, n24 = 0; const hs = Array(24).fill(0), hn = Array(24).fill(0);
    for (const s of samples) {
      const v = s.d[c]; if (v == null) continue;
      if (now - s.t <= 24 * 3600 * 1000) { s24 += v; n24++; }
      const h = new Date(s.t).getUTCHours(); hs[h] += v; hn[h]++;
    }
    coins[c] = { now: last?.d[c] ?? null, avg24: n24 ? Math.round(s24 / n24) : null, n24,
      hours: hs.map((v, i) => hn[i] ? Math.round(v / hn[i]) : null), hoursN: hn };
  }
  const first = samples[0]?.t ?? null;
  const body = JSON.stringify({ updated: last?.t ?? null, since: first, days: first ? (now - first) / 86400000 : 0, everyMin: EVERY_MS / 60000, coins });
  cache = { at: Date.now(), body }; return body;
}

http.createServer((req, res) => {
  const h = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' };
  if (req.method === 'GET' && req.url.startsWith('/clock.json')) { res.writeHead(200, { ...h, 'content-type': 'application/json' }); return res.end(summary()); }
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) { res.writeHead(200, { ...h, 'content-type': 'text/plain' }); return res.end(`isobath depth clock ok · ${samples.length} samples`); }
  res.writeHead(404, h); res.end('not found');
}).listen(PORT, () => log(`depth clock listening on ${PORT}, data in ${DATA_DIR}`));

(async function loop() {
  for (;;) {
    const t = Date.now();
    try { await sample(); } catch (e) { log('sample failed:', e.message); }
    await sleep(Math.max(10000, EVERY_MS - (Date.now() - t)));
  }
})();
