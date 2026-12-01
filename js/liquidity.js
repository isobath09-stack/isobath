// Liquidity board: live order-book depth for the most traded Hyperliquid perps, so anyone can size an exit before placing it.
import { marketCtx, book } from './hl.js';
import { midOf, depthWithin, sellImpact, mergeBooks } from './depth.js';
import { esc, usd, px } from './fmt.js';

const TOP = 40, SIZES = [1e4, 1e5, 1e6, 5e6];
const L = { rows: null, err: '', busy: false, at: 0, done: 0, total: 0, size: 1e5, sort: 'd100', dir: -1, q: '' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function measure(coin, ctx, b) {
  const mid = midOf(b) || ctx.mid; if (!mid) return null;
  const d50 = depthWithin(b, 'bid', 50, mid), d100 = depthWithin(b, 'bid', 100, mid), a100 = depthWithin(b, 'ask', 100, mid);
  return { coin, mid, vol: ctx.dayVol || 0, d50: d50.usd, d50p: d50.partial, d100: d100.usd, d100p: d100.partial, a100: a100.usd, a100p: a100.partial, b };
}

export async function loadLiquidity(onUpdate = () => {}) {
  if (L.busy || Date.now() - L.at < 120000) return L;
  L.busy = true; L.err = '';
  try {
    const ctx = await marketCtx();
    const coins = [...ctx.values()].filter(c => c.mid && c.dayVol).sort((a, b) => b.dayVol - a.dayVol).slice(0, TOP);
    const rows = []; L.total = coins.length; L.done = 0;
    for (let i = 0; i < coins.length; i += 4) {
      const part = await Promise.all(coins.slice(i, i + 4).map(c => Promise.all([book(c.coin), book(c.coin, 4), book(c.coin, 3)]).then(([f, k4, k3]) => measure(c.coin, c, mergeBooks(mergeBooks(f, k4), k3))).catch(() => null)));
      part.forEach(r => r && rows.push(r)); L.done = Math.min(coins.length, i + 4);
      if (!L.rows || L.rows.length < rows.length) L.rows = [...rows];
      onUpdate(); await sleep(150);
    }
    L.rows = rows; L.at = Date.now();
  } catch (e) { L.err = e.message || 'Hyperliquid API unreachable'; }
  L.busy = false; onUpdate(); return L;
}

export function setLiquidity(k, v) {
  if (k === 'size') L.size = +v;
  else if (k === 'q') L.q = String(v || '').toUpperCase().trim();
  else if (k === 'sort') { if (L.sort === v) L.dir = -L.dir; else { L.sort = v; L.dir = v === 'cost' || v === 'coin' ? 1 : -1; } }
}

const cost = r => { const s = sellImpact(r.b, L.size, r.mid); return s.complete ? s.avgBps : Infinity; };
const fmtCost = v => v === Infinity ? 'beyond book' : v < 1 ? '<0.01%' : (v / 100).toFixed(2) + '%';
const plus = (v, p) => `${usd(v)}${p ? '+' : ''}`;

export function liquidityView() {
  const rows = (L.rows || []).filter(r => !L.q || r.coin.includes(L.q)).map(r => ({ ...r, cost: cost(r) }));
  const key = { coin: r => r.coin, d50: r => r.d50, d100: r => r.d100, a100: r => r.a100, cost: r => r.cost, vol: r => r.vol }[L.sort];
  rows.sort((a, b) => { const x = key(a), y = key(b); return (x > y ? 1 : x < y ? -1 : 0) * L.dir; });
  const maxD = Math.max(1, ...(L.rows || []).map(r => r.d100));
  const bar = v => `<span class="lbar"><i style="width:${Math.max(2, 100 * Math.sqrt(v / maxD)).toFixed(1)}%"></i></span>`;
  const th = (k, label, num = true) => `<th class="${num ? 'num' : ''}"><button class="sortb" data-liq-sort="${k}" aria-pressed="${L.sort === k}">${label}${L.sort === k ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th>`;
  const status = L.err && !L.rows ? `<p class="liq">${esc(L.err)}. Retrying in a moment.</p>`
    : !L.rows ? '<p class="faint">Reading Hyperliquid order books…</p>'
    : L.busy ? `<p class="faint" style="font-size:13px">Reading order books… ${L.done}/${L.total}</p>`
    : `<p class="faint" style="font-size:13px">Updated ${new Date(L.at).toLocaleTimeString()} · refreshes every 2 minutes.</p>`;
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
    ${rows.length ? `<div class="scroll"><table class="liq-table"><thead><tr>${th('coin', 'Coin', false)}${th('cost', `Cost to sell ${usd(L.size, 0)}`)}${th('d100', 'Bids within 1%')}<th class="hide-s" aria-hidden="true"></th><th class="num hide-s"><button class="sortb" data-liq-sort="d50" aria-pressed="${L.sort === 'd50'}">Bids within 0.5%${L.sort === 'd50' ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th><th class="num hide-s"><button class="sortb" data-liq-sort="a100" aria-pressed="${L.sort === 'a100'}">Asks within 1%${L.sort === 'a100' ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th><th class="num hide-s"><button class="sortb" data-liq-sort="vol" aria-pressed="${L.sort === 'vol'}">24h volume${L.sort === 'vol' ? (L.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th></tr></thead><tbody>
      ${rows.map(r => `<tr><td><b>${esc(r.coin)}</b> <span class="faint n" style="font-size:12px">${px(r.mid)}</span></td>
        <td class="num ${r.cost === Infinity || r.cost >= 100 ? 'liq' : r.cost < 10 ? 'ok' : ''}">${fmtCost(r.cost)}</td>
        <td class="num">${plus(r.d100, r.d100p)}</td><td class="hide-s" style="width:16%">${bar(r.d100)}</td>
        <td class="num hide-s">${plus(r.d50, r.d50p)}</td>
        <td class="num hide-s">${plus(r.a100, r.a100p)}</td>
        <td class="num faint hide-s">${usd(r.vol)}</td></tr>`).join('')}
    </tbody></table></div>` : (L.rows ? '<p class="faint">No coin matches that name.</p>' : '')}
    <p class="note" style="margin-top:18px">Cost to sell is the average price impact of a market sell of that size into the resting bids, against the mid price. Read from Hyperliquid's public order book, full precision near the price, then grouped to 4 and 3 significant figures further out; a + means the visible book ends before that distance, so real depth is at least that much. Fees are not included. This is the same depth measurement Isobath uses to size loans and liquidations. Not financial advice.</p>
  </section>`;
}
