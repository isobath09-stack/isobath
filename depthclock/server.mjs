// Isobath depth clock: samples Hyperliquid order-book depth for the most traded perps every 5 minutes
// and serves the history as JSON for useisobath.xyz/#liquidity.
// Read-only: it only calls Hyperliquid's public info API. No keys, no wallet, no chain writes.
// Runs as its own Railway service, separate from the keeper. Node 18+ (built-in fetch), no dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { measureRadar, radarJson } from './radar.mjs';

const HL = process.env.HL_URL || 'https://api.hyperliquid.xyz/info';
const TOP = 40, EVERY_MS = 5 * 60 * 1000, KEEP_MS = 7 * 24 * 3600 * 1000;
const DATA_DIR = process.env.DATA_DIR || './data';
const FILE = path.join(DATA_DIR, 'samples.json');
const PORT = +process.env.PORT || 8080;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- storage: { t: ms, d: { COIN: bidsWithin1pctUsd } }[] ---------- */
let samples = [];
let latest = null;   // full table from the last sample, served at /latest.json so the site can show it instantly
try { fs.mkdirSync(DATA_DIR, { recursive: true }); samples = JSON.parse(fs.readFileSync(FILE, 'utf8')); log(`loaded ${samples.length} samples`); }
catch { log('no saved samples yet, starting fresh'); }
try { latest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'latest.json'), 'utf8')); } catch {}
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
const midOf = b => (b.bids[0] && b.asks[0] ? (b.bids[0].px + b.asks[0].px) / 2 : null);
function within(b, side, bps, mid) {
  const lv = side === 'bid' ? b.bids : b.asks, lim = side === 'bid' ? mid * (1 - bps / 1e4) : mid * (1 + bps / 1e4);
  let usd = 0; for (const l of lv) { if (side === 'bid' ? l.px < lim : l.px > lim) break; usd += l.px * l.sz; }
  const last = lv.at(-1)?.px, reach = last ? Math.abs(mid - last) / mid * 1e4 : 0;
  return { usd: Math.round(usd), partial: reach < bps };
}
function sellCost(b, usd, mid) {
  let left = usd, got = 0, qty = 0;
  for (const l of b.bids) { const take = Math.min(left, l.px * l.sz); if (take <= 0) break; qty += take / l.px; got += take; left -= take; if (left <= 0) break; }
  if (left > 1e-9 || !qty) return null;   // the visible book can't fill it
  return Math.round((mid - got / qty) / mid * 1e4 * 100) / 100;   // average impact, bps
}
const SIZES = [1e4, 1e5, 1e6, 5e6];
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
  const d = {}, rows = [];
  for (const c of coins) {
    try {
      const f = await book(c.coin); await sleep(120);
      const k4 = await book(c.coin, 4); await sleep(120);
      const k3 = await book(c.coin, 3); await sleep(120);
      const b = merge(merge(f, k4), k3), mid = midOf(b);
      const v = bidsWithin(b, 100);
      if (v != null) d[c.coin] = Math.round(v);
      if (mid) {
        const d50 = within(b, 'bid', 50, mid), d100 = within(b, 'bid', 100, mid), a100 = within(b, 'ask', 100, mid);
        rows.push({ coin: c.coin, mid, vol: Math.round(c.vol), d50: d50.usd, d50p: d50.partial, d100: d100.usd, d100p: d100.partial, a100: a100.usd, a100p: a100.partial,
          costs: Object.fromEntries(SIZES.map(z => [z, sellCost(b, z, mid)])) });
      }
    } catch (e) { log('skip', c.coin, e.message); }
  }
  latest = { at: Date.now(), rows };
  try { fs.writeFileSync(path.join(DATA_DIR, 'latest.json'), JSON.stringify(latest)); } catch {}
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

/* ---------- creator fees (8 Dec): every MONTRA → USDC swap of the team wallet, so the site and /stats count up on their own ---------- */
// Read-only: public Transfer logs on Elysium. The site adds the swaps made after the total typed on it, so nothing counts twice.
const RPC = process.env.RPC || 'https://rpc.elysium.kinetiq.xyz';
const DEV = '0x2c21fd672225925fa9d12351de512b9415568d74';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', MONTRA = '0x063f7cc5339f92a5fd7baf3d22233044fda1f327';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const FEES_FILE = path.join(DATA_DIR, 'fees.json');
let FEES = { block: 0, swaps: [] };
try { FEES = JSON.parse(fs.readFileSync(FEES_FILE, 'utf8')); FEES.swaps ||= []; } catch {}
const isLimit = m => /rate limit|too many|429|get an api key/i.test(String(m || ''));
async function rpc1(method, params) {
  for (let k = 0; ; k++) {
    let msg;
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch {}
      if (j && !j.error && 'result' in j) { await sleep(300); return j.result; }
      msg = j?.error?.message || txt.slice(0, 200) || `HTTP ${r.status}`;
      if (!isLimit(msg) && r.status !== 429) throw new Error(msg);
    } catch (e) { if (!isLimit(e.message) && !/fetch failed|timeout|aborted/i.test(e.message)) throw e; msg = e.message; }
    if (k >= 7) throw new Error(msg);
    await sleep(Math.min(30000, 2000 * 2 ** k) + Math.random() * 1000);
  }
}
async function feesStep() {
  const latest = parseInt(await rpc1('eth_blockNumber', []), 16);
  if (!FEES.block) FEES.block = Math.max(0, latest - 20000);   // a short look back is harmless: the site only adds swaps after its own total
  if (latest <= FEES.block) return false;
  const from = FEES.block + 1, to = Math.min(latest, from + 2000), hex = n => '0x' + n.toString(16), dev = '0x' + DEV.slice(2).padStart(64, '0');
  const ins = await rpc1('eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), address: USDC, topics: [TRANSFER, null, dev] }]);
  const outs = await rpc1('eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), address: MONTRA, topics: [TRANSFER, dev] }]);
  const sold = new Set((outs || []).map(l => l.transactionHash));
  for (const l of ins || []) {
    if (!sold.has(l.transactionHash) || FEES.swaps.some(x => x.hash === l.transactionHash)) continue;
    const usd = Math.round(Number(BigInt(l.data.slice(0, 66))) / 1e4) / 100;
    let ts = Date.now();
    try { ts = parseInt((await rpc1('eth_getBlockByNumber', [l.blockNumber, false])).timestamp, 16) * 1000; } catch {}
    FEES.swaps.push({ hash: l.transactionHash, ts, usd }); log('fee swap', usd, l.transactionHash);
  }
  FEES.swaps = FEES.swaps.slice(-300); FEES.block = to; FEES.at = Date.now();
  try { fs.writeFileSync(FEES_FILE + '.tmp', JSON.stringify(FEES)); fs.renameSync(FEES_FILE + '.tmp', FEES_FILE); } catch {}
  return latest - to > 0;
}
(async function feesLoop() {
  await sleep(5000);
  for (;;) {
    let behind = false;
    try { behind = await feesStep(); } catch (e) { log('fees failed:', e.message); }
    await sleep(behind ? 2000 : 60000);
  }
})();

http.createServer((req, res) => {
  const h = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' };
  if (req.method === 'GET' && req.url.startsWith('/clock.json')) { res.writeHead(200, { ...h, 'content-type': 'application/json' }); return res.end(summary()); }
  if (req.method === 'GET' && req.url.startsWith('/latest.json')) { res.writeHead(latest ? 200 : 503, { ...h, 'content-type': 'application/json' }); return res.end(JSON.stringify(latest || { error: 'first sample still running' })); }
  if (req.method === 'GET' && req.url.startsWith('/radar.json')) { const j = radarJson(); res.writeHead(j ? 200 : 503, { ...h, 'content-type': 'application/json' }); return res.end(j || JSON.stringify({ error: 'first radar pass still running' })); }
  if (req.method === 'GET' && req.url.startsWith('/fees.json')) { res.writeHead(200, { ...h, 'cache-control': 'public, max-age=30', 'content-type': 'application/json' }); return res.end(JSON.stringify({ swaps: FEES.swaps, block: FEES.block, at: FEES.at || 0 })); }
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

// Elysium Liquidity Radar, every 5 minutes, after a short start delay
(async function radarLoop() {
  await sleep(20000);
  for (;;) {
    const t = Date.now();
    try { await measureRadar(log); } catch (e) { log('radar failed:', e.message); }
    await sleep(Math.max(30000, EVERY_MS - (Date.now() - t)));
  }
})();
