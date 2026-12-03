// Liquidity board: live order-book depth for the most traded Hyperliquid perps, so anyone can size an exit before placing it.
import { marketCtx, book } from './hl.js';
import { midOf, depthWithin, sellImpact, mergeBooks } from './depth.js';
import { esc, usd, px } from './fmt.js';
import { CLOCK_URL } from './config.js';

const TOP = 40, SIZES = [1e4, 1e5, 1e6, 5e6];
const L = { rows: null, err: '', busy: false, at: 0, done: 0, total: 0, size: 1e5, sort: 'd100', dir: -1, q: '', clockCoin: 'HYPE' };
// Depth history from the clock service. Any failure leaves C.data null and the page works as before.
const C = { data: null, at: 0, busy: false };
const MIN_24H = 144;   // 12 hours of 5-minute samples before a 24h average is shown
async function loadClock(onUpdate = () => {}) {
  if (!CLOCK_URL || C.busy || Date.now() - C.at < 120000) return;
  C.busy = true;
  try { const r = await fetch(CLOCK_URL.replace(/\/$/, '') + '/clock.json', { signal: AbortSignal.timeout(10000) }); if (r.ok) { const j = await r.json(); if (j && j.coins) { C.data = j; C.at = Date.now(); } } } catch {}
  C.busy = false; onUpdate();
}
const vsAvg = r => { const c = C.data?.coins?.[r.coin]; return c && c.avg24 && c.n24 >= MIN_24H ? r.d100 / c.avg24 - 1 : null; };
const vsTxt = v => v == null ? '—' : (v >= 0 ? '+' : '−') + Math.abs(v * 100).toFixed(0) + '%';
const vsCls = v => v == null ? 'faint' : v <= -0.3 ? 'liq' : v <= -0.15 ? 'warn' : v >= 0 ? 'ok' : '';
function clockBlock() {
  const c = C.data?.coins?.[L.clockCoin]; if (!c) return '';
  const hrs = c.hours, have = hrs.filter(v => v != null).length; if (!have) return '';
  const vals = hrs.filter(v => v != null), mx = Math.max(...vals), avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const W = 1180, H = 300, P = 40, bw = (W - 2 * P) / 24, nowH = new Date().getUTCHours();
  let svg = '';
  hrs.forEach((v, h) => {
    const x = P + h * bw;
    if (v != null) { const hh = (H - 70) * v / mx, y = H - 36 - hh; svg += `<rect x="${(x + 3).toFixed(1)}" y="${y.toFixed(1)}" width="${(bw - 6).toFixed(1)}" height="${hh.toFixed(1)}" fill="${h === nowH ? 'var(--ink)' : 'var(--bid)'}" opacity="${h === nowH ? 1 : (0.35 + 0.6 * v / mx).toFixed(2)}"><title>${String(h).padStart(2, '0')}:00 UTC · ${usd(v)}</title></rect>`; if (h === nowH) svg += `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 8).toFixed(1)}" text-anchor="middle" font-size="12" fill="var(--ink)" font-family="var(--mono)">now</text>`; }
    else svg += `<rect x="${(x + 3).toFixed(1)}" y="${H - 40}" width="${(bw - 6).toFixed(1)}" height="4" fill="var(--rule)"/>`;
    if (h % 3 === 0) svg += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 14}" text-anchor="middle" font-size="12" fill="var(--faint)" font-family="var(--mono)">${String(h).padStart(2, '0')}:00</text>`;
  });
  const ya = H - 36 - (H - 70) * avg / mx;
  svg += `<line x1="${P}" x2="${W - P}" y1="${ya.toFixed(1)}" y2="${ya.toFixed(1)}" stroke="var(--warn)" stroke-dasharray="4 5"/><text x="${W - P}" y="${(ya - 8).toFixed(1)}" text-anchor="end" font-size="12" fill="var(--warn)" font-family="var(--mono)">average ${usd(avg)}</text>`;
  const full = have >= 20, hi = hrs.indexOf(Math.max(...vals)), lo = hrs.indexOf(Math.min(...vals));
  const days = C.data.days || 0, span = days >= 1 ? `last ${Math.min(7, Math.floor(days))} day${Math.floor(days) === 1 ? '' : 's'}` : 'collected so far';
  const line = full ? `Deepest at ${String(hi).padStart(2, '0')}:00 UTC (${usd(hrs[hi])}), thinnest at ${String(lo).padStart(2, '0')}:00 UTC (${usd(hrs[lo])}): the book is ${hrs[lo] > 0 ? (hrs[hi] / hrs[lo]).toFixed(1) + '×' : 'far'} deeper at its best hour, so a large exit moves the price less then.`
    : `Collecting: ${have} of 24 hours measured so far. The clock fills in over the first day and gets more reliable over a week.`;
  const coins = (L.rows || []).map(r => r.coin).filter(k => C.data.coins[k]);
  return `<h2 style="margin-top:44px;font-size:clamp(26px,2.6vw,34px)">${esc(L.clockCoin)} liquidity clock</h2>
    <p class="sub" style="margin-top:8px;max-width:72ch">Average bids within 1% of price by hour of day (UTC), ${span}. ${line}</p>
    <div class="liq-tools" style="margin:14px 0 4px"><select data-liq-clock aria-label="Coin for the liquidity clock">${coins.map(k => `<option ${k === L.clockCoin ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></div>
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block" role="img" aria-label="${esc(L.clockCoin)} bid depth by hour of day">${svg}</svg>`;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function measure(coin, ctx, b) {
  const mid = midOf(b) || ctx.mid; if (!mid) return null;
  const d50 = depthWithin(b, 'bid', 50, mid), d100 = depthWithin(b, 'bid', 100, mid), a100 = depthWithin(b, 'ask', 100, mid);
  const costs = Object.fromEntries(SIZES.map(z => { const c = sellImpact(b, z, mid); return [z, c.complete ? c.avgBps : null]; }));
  return { coin, mid, vol: ctx.dayVol || 0, d50: d50.usd, d50p: d50.partial, d100: d100.usd, d100p: d100.partial, a100: a100.usd, a100p: a100.partial, costs };
}

// Instant table: the last saved table in this browser, then the clock service's 5-minute snapshot, then a live read.
const LCACHE = 'isobath.liq.v1';
try { const c = JSON.parse(localStorage.getItem(LCACHE) || 'null'); if (c?.rows?.length && Date.now() - c.at < 6 * 3600e3) { L.rows = c.rows; L.at = c.at; L.src = 'cache'; } } catch {}
const keep = () => { try { localStorage.setItem(LCACHE, JSON.stringify({ at: L.at, rows: L.rows })); } catch {} };
async function loadSnapshot(onUpdate) {
  if (!CLOCK_URL) return;
  try {
    const r = await fetch(CLOCK_URL.replace(/\/$/, '') + '/latest.json', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return; const j = await r.json();
    if (j?.rows?.length && Date.now() - j.at < 20 * 60e3 && (!L.at || j.at > L.at) && L.src !== 'live') { L.rows = j.rows; L.at = j.at; L.src = 'snapshot'; keep(); onUpdate(); }
  } catch {}
}
async function loadLiquidity(onUpdate = () => {}) {
  if (L.busy || (L.src === 'live' && Date.now() - L.at < 120000)) return L;
  L.busy = true; L.err = '';
  loadSnapshot(onUpdate);
  try {
    const ctx = await marketCtx();
    const coins = [...ctx.values()].filter(c => c.mid && c.dayVol).sort((a, b) => b.dayVol - a.dayVol).slice(0, TOP);
    const rows = []; L.total = coins.length; L.done = 0;
    for (let i = 0; i < coins.length; i += 8) {
      const part = await Promise.all(coins.slice(i, i + 8).map(c => Promise.all([book(c.coin), book(c.coin, 4), book(c.coin, 3)]).then(([f, k4, k3]) => measure(c.coin, c, mergeBooks(mergeBooks(f, k4), k3))).catch(() => null)));
      part.forEach(r => r && rows.push(r)); L.done = Math.min(coins.length, i + 8);
      if (!L.rows) { L.rows = [...rows]; }   // only the very first visit, with nothing saved, fills in progressively
      onUpdate(); await sleep(120);
    }
    if (rows.length >= Math.min(L.rows?.length || 0, coins.length) * 0.8) { L.rows = rows; L.at = Date.now(); L.src = 'live'; keep(); }
  } catch (e) { L.err = e.message || 'Hyperliquid API unreachable'; }
  L.busy = false; onUpdate(); return L;
}

function setLiquidity(k, v) {
  if (k === 'size') L.size = +v;
  else if (k === 'q') L.q = String(v || '').toUpperCase().trim();
  else if (k === 'clock') L.clockCoin = String(v || 'HYPE');
  else if (k === 'sort') { if (L.sort === v) L.dir = -L.dir; else { L.sort = v; L.dir = v === 'cost' || v === 'coin' ? 1 : -1; } }
}

const cost = r => { const v = r.costs?.[L.size]; return v == null ? Infinity : v; };
const fmtCost = v => v === Infinity ? 'beyond book' : v < 1 ? '<0.01%' : (v / 100).toFixed(2) + '%';
const plus = (v, p) => `${usd(v)}${p ? '+' : ''}`;

function liquidityView() {
  const rows = (L.rows || []).filter(r => !L.q || r.coin.includes(L.q)).map(r => ({ ...r, cost: cost(r), vs: vsAvg(r) }));
  const hasVs = rows.some(r => r.vs != null);
  const key = { coin: r => r.coin, d50: r => r.d50, d100: r => r.d100, a100: r => r.a100, cost: r => r.cost, vol: r => r.vol, vs: r => r.vs ?? 9 }[L.sort];
  rows.sort((a, b) => { const x = key(a), y = key(b); return (x > y ? 1 : x < y ? -1 : 0) * L.dir; });
  const maxD = Math.max(1, ...(L.rows || []).map(r => r.d100));
  const bar = v => `<span class="lbar"><i style="width:${Math.max(2, 100 * Math.sqrt(v / maxD)).toFixed(1)}%"></i></span>`;
  const th = (k, label, num = true) => `<th class="${num ? 'num' : ''}"><button class="sortb" data-liq-sort="${k}" aria-pressed="${L.sort === k}">${label}${L.sort === k ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th>`;
  const status = L.err && !L.rows ? `<p class="liq">${esc(L.err)}. Retrying in a moment.</p>`
    : !L.rows ? '<p class="faint">Reading Hyperliquid order books…</p>'
    : `<p class="faint" style="font-size:13px">Updated ${new Date(L.at).toLocaleTimeString()}${L.src !== 'live' ? ' · reading the live books…' : ' · refreshes every 2 minutes.'}</p>`;
  const top = [...(L.rows || [])].sort((a, b) => b.d100 - a.d100).slice(0, 5);
  const share = top.length ? 'https://x.com/intent/tweet?text=' + encodeURIComponent(`Hyperliquid liquidity right now, bids within 1% of price:\n\n${top.map(r => `${r.coin} ${plus(r.d100, r.d100p)}`).join('\n')}\n\nCheck any coin before you size an exit: useisobath.xyz/#liquidity`) : null;
  return `<section class="wrap" style="padding-top:40px">
    <h1 style="font-size:clamp(34px,4.4vw,60px);max-width:18ch">How much can each market absorb?</h1>
    <p class="sub" style="font-size:17px;max-width:60ch;margin-top:16px">Live order-book depth for the ${TOP} most traded perps on Hyperliquid. Pick the size you want to exit and see what selling it into the book costs right now, before you place the order.</p>
    <div class="liq-tools">
      <div class="seg" role="group" aria-label="Size to sell">${SIZES.map(v => `<button data-liq-size="${v}" aria-pressed="${L.size === v}">Sell ${usd(v, 0)}</button>`).join('')}</div>
      <input class="liq-search" type="search" placeholder="Find a coin" aria-label="Find a coin" value="${esc(L.q)}" data-liq-q>
      ${share ? `<a class="btn" href="${share}" target="_blank" rel="noopener">Share on X</a>` : ''}
    </div>
    ${status}
    ${(() => { const thin = (L.rows || []).map(r => ({ coin: r.coin, vs: vsAvg(r) })).filter(r => r.vs != null && r.vs <= -0.3).sort((a, b) => a.vs - b.vs).slice(0, 5);
      return thin.length ? `<div class="risk-box" style="margin:6px 0 14px;border-color:var(--liq)"><b>Thinner than usual right now:</b> ${thin.map(t => `${esc(t.coin)} ${vsTxt(t.vs)}`).join(', ')} against their 24-hour average. A thin book moves further on the same selling.</div>` : ''; })()}
    ${rows.length ? `<div class="scroll"><table class="liq-table"><thead><tr>${th('coin', 'Coin', false)}${th('cost', `Cost to sell ${usd(L.size, 0)}`)}${th('d100', 'Bids within 1%')}<th class="hide-s" aria-hidden="true"></th>${hasVs ? th('vs', 'vs 24h average') : ''}<th class="num hide-s"><button class="sortb" data-liq-sort="d50" aria-pressed="${L.sort === 'd50'}">Bids within 0.5%${L.sort === 'd50' ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th><th class="num hide-s"><button class="sortb" data-liq-sort="a100" aria-pressed="${L.sort === 'a100'}">Asks within 1%${L.sort === 'a100' ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th><th class="num hide-s"><button class="sortb" data-liq-sort="vol" aria-pressed="${L.sort === 'vol'}">24h volume${L.sort === 'vol' ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th></tr></thead><tbody>
      ${rows.map(r => `<tr><td><button class="sortb" data-liq-clockpick="${esc(r.coin)}" title="Show its liquidity clock"><b>${esc(r.coin)}</b></button> <span class="faint n hide-s" style="font-size:12px">${px(r.mid)}</span></td>
        <td class="num ${r.cost === Infinity || r.cost >= 100 ? 'liq' : r.cost < 10 ? 'ok' : ''}">${fmtCost(r.cost)}</td>
        <td class="num">${plus(r.d100, r.d100p)}</td><td class="hide-s" style="width:16%">${bar(r.d100)}</td>${hasVs ? `<td class="num ${vsCls(r.vs)}"><b>${vsTxt(r.vs)}</b></td>` : ''}
        <td class="num hide-s">${plus(r.d50, r.d50p)}</td>
        <td class="num hide-s">${plus(r.a100, r.a100p)}</td>
        <td class="num faint hide-s">${usd(r.vol)}</td></tr>`).join('')}
    </tbody></table></div>` : (L.rows ? '<p class="faint">No coin matches that name.</p>' : '')}
    ${clockBlock()}
    <p class="note" style="margin-top:18px">${C.data ? 'The 24-hour comparison and the clock come from depth sampled every 5 minutes since ' + new Date(C.data.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + '. ' : ''}Cost to sell is the average price impact of a market sell of that size into the resting bids, against the mid price. Read from Hyperliquid's public order book, full precision near the price, then grouped to 4 and 3 significant figures further out; a + means the visible book ends before that distance, so real depth is at least that much. Fees are not included. This is the same depth measurement Isobath uses to size loans and liquidations. Not financial advice.</p>
  </section>`;
}

export { loadClock, loadLiquidity, setLiquidity, liquidityView };
