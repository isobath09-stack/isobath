import { ASSETS, RISK, ELYSIUM, DEPLOYMENTS, HL, REHEARSAL, LIVE_ORACLE } from './config.js';
import { startKeeper, keeperStatus } from './keeper.js';
import { store, poll, recompute, hlStatus, ammStatus } from './store.js';
import { computeRisk, health, liqPrice } from './risk.js';
const SIZES = [[1e5, '$100K'], [1e6, '$1M'], [1e7, '$10M'], [1e8, '$100M']];
import { midOf, dwp } from './depth.js';
import { twap, vwap, METHODS, report } from './oracle.js';
import { sounding, impactCurve } from './charts.js';
import { chain, refresh as refreshChain, act as chainAct, marketOf, anyMarket, explain, GAS_RESERVE_HYPE, normAmount, COMMA_MSG } from './chain.js';
import { underwrite } from './credit.js';
import { docsView, historyBlock, loadHistory, contractsTable, footerHtml, ISOB } from './docs.js';
import { esc, usd, px, pct, bpsFmt, short, ago } from './fmt.js';
import { statsView, loadStats } from './stats.js';
import { cineHtml, cineUpdate, startCine } from './cine.js';
import { liquidityView, loadLiquidity, setLiquidity, loadClock } from './liquidity.js';

const $ = (s, r = document) => r.querySelector(s);
const view = $('#view');
const UI = { busy: null, busyMsg: '', lastErr: '', cmp: { size: 1e7, depth: 100 }, route: 'home', ref: 1e6, maxBps: 300, hover: null, tab: 'borrow', oracle: { method: 'dwp', windowMin: 30, bandBps: 50 }, credit: null, creditErr: '', creditBusy: false, wallet: null };
const ro = new Set();

/* ---------- status + banner ---------- */
function paintStatus() {
  const hl = hlStatus.ok ? ['on', 'Hyperliquid live'] : hlStatus.ok === false ? ['off', 'Hyperliquid offline'] : ['', 'Connecting'];
  const el = ammStatus.ok ? ['on', 'Elysium AMM'] : ammStatus.ok === false ? ['off', 'Elysium AMM offline'] : ['', 'Elysium AMM'];
  $('#status').innerHTML = `<span class="${hl[0]}"><i></i><span class="lbl">${hl[1]}</span></span><span class="${el[0]} hide-s"><i></i><span class="lbl">${el[1]}</span></span>`;
  const b = $('#banner');
  const watch = keeperStatus.mode === 'watch' ? `<div class="banner"><b>Oracle live on Elysium</b> <a class="n" href="${ELYSIUM.explorer}/address/${LIVE_ORACLE.source}" target="_blank" rel="noopener">${short(LIVE_ORACLE.source)}</a> · ${keeperStatus.onchainPrice ? `HYPE ${px(keeperStatus.onchainPrice)} with order-book depth, written on-chain ${ago(keeperStatus.onchainTs * 1000)} ago` : esc(keeperStatus.err || 'reading the chain…')}. Any Elysium contract can read it with one view call.</div>` : '';
  const live = !REHEARSAL && keeperStatus.mode === 'live' ? `<div class="banner"><b>Oracle live on Elysium</b> <a class="n" href="${ELYSIUM.explorer}/address/${LIVE_ORACLE.source}" target="_blank" rel="noopener">${short(LIVE_ORACLE.source)}</a> · ${keeperStatus.onchainPrice ? `on-chain HYPE ${px(keeperStatus.onchainPrice)}, reported ${ago(keeperStatus.onchainTs * 1000)} ago` : 'no report yet'} · keeper gas ${keeperStatus.gasLeft == null ? '…' : keeperStatus.gasLeft.toFixed(4) + ' HYPE'}${keeperStatus.err ? ` · <span class="liq">${esc(keeperStatus.err)}</span>` : keeperStatus.waiting ? ` · <span class="faint">waiting: ${esc(keeperStatus.waiting)}</span>` : ''}. Keep this tab open to keep the oracle fresh.</div>` : '';
  const reh = REHEARSAL ? `<div class="banner"><b>Rehearsal.</b> Local copy of Elysium with test funds — nothing here is on the real chain. Keeper: ${keeperStatus.err ? `<span class="liq">${esc(keeperStatus.err)}</span>` : keeperStatus.last ? `${keeperStatus.posts} reports posted, last ${ago(keeperStatus.last)} ago` : 'starting…'}</div>` : '';
  if (store.mode === 'offline') b.innerHTML = reh + live + watch + `<div class="banner"><b>Hyperliquid API unreachable.</b> ${esc(hlStatus.error || '')}. Numbers stay at their last live values and retry every few seconds.</div>`;
  else b.innerHTML = reh + live + watch;
}

/* ---------- router ---------- */
const ROUTES = ['home', 'borrow', 'lend', 'markets', 'liquidity', 'stats', 'oracle', 'credit', 'portfolio', 'protocol', 'docs'];
function route() {
  const h = (location.hash || '#home').slice(1);
  UI.docSec = h.startsWith('docs-') ? h.slice(5) : null;
  UI.route = h.startsWith('m-') ? 'market' : UI.docSec ? 'docs' : ROUTES.includes(h) ? h : 'home';
  if (UI.route === 'market') { const c = h.slice(2).toUpperCase(); if (store.assets.has(c)) store.focus = c; }
  if (UI.route === 'borrow' || UI.route === 'lend') store.focus = 'HYPE';
  document.querySelectorAll('details.more').forEach(d => { d.open = false; });
  const cur = UI.docSec === 'faq' ? 'docs-faq' : UI.route === 'market' ? 'markets' : UI.route;
  document.querySelectorAll('.nav a,.bottom a,.more-menu a').forEach(a => a.toggleAttribute('aria-current', a.getAttribute('href') === '#' + cur));
  ro.forEach(o => o.disconnect()); ro.clear();
  window.scrollTo(0, 0);
  render(true);
}
function render(first = false) {
  paintStatus();
  const r = UI.route;
  if (r === 'home') return first ? homeView() : homeUpdate();
  if (r === 'borrow') return first ? borrowView() : borrowUpdate();
  if (r === 'lend') return first ? lendView() : lendUpdate();
  if (r === 'markets') return marketsView();
  if (r === 'market') return first ? marketView() : marketUpdate();
  if (r === 'oracle') return (first || !view.contains(document.activeElement) || document.activeElement === document.body) && oracleView();
  if (r === 'credit') return first && creditView();
  if (r === 'portfolio') return portfolioView();
  if (r === 'protocol') return first && protocolView();
  if (r === 'liquidity') { if (first) { paintLiq(); loadLiquidity(paintLiq); loadClock(paintLiq); } return; }
  if (r === 'stats') { if (first) { view.innerHTML = statsView(); loadStats(() => { if (UI.route === 'stats') view.innerHTML = statsView(); }); } return; }
  if (r === 'docs' && first) { view.innerHTML = docsView(); if (UI.docSec) requestAnimationFrame(() => document.getElementById('d-' + UI.docSec)?.scrollIntoView()); }
}
function paintLiq() {
  if (UI.route !== 'liquidity') return;
  const f = document.activeElement?.matches?.('[data-liq-q]') ? document.activeElement.selectionStart : null;
  view.innerHTML = liquidityView();
  if (f != null) { const i = view.querySelector('[data-liq-q]'); i.focus(); i.setSelectionRange(f, f); }
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-liq-size],[data-liq-sort],[data-liq-clockpick]'); if (!t) return;
  if (t.dataset.liqSize) setLiquidity('size', t.dataset.liqSize);
  else if (t.dataset.liqClockpick) { setLiquidity('clock', t.dataset.liqClockpick); paintLiq(); document.querySelector('[data-liq-clock]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  else setLiquidity('sort', t.dataset.liqSort);
  paintLiq();
});
document.addEventListener('input', e => { if (e.target.matches?.('[data-liq-q]')) { setLiquidity('q', e.target.value); paintLiq(); } });
document.addEventListener('change', e => { if (e.target.matches?.('[data-liq-clock]')) { setLiquidity('clock', e.target.value); paintLiq(); } });
setInterval(() => { if (UI.route === 'liquidity') { loadLiquidity(paintLiq); loadClock(paintLiq); } }, 30000);
function bindCanvas(canvas, draw) {
  const o = new ResizeObserver(() => draw()); o.observe(canvas); ro.add(o); draw();
  canvas.addEventListener('pointermove', e => { const r = canvas.getBoundingClientRect(); UI.hover = { x: e.clientX - r.left, y: e.clientY - r.top }; draw(); });
  canvas.addEventListener('pointerleave', () => { UI.hover = null; draw(); });
}

/* ---------- shared bits ---------- */
const A = c => store.assets.get(c);
const gradeCls = g => (g === 'Deep' ? 'ok' : g === 'Moderate' ? 'bidc' : g === 'Thin' ? 'warn' : 'liq');
function riskTable(compact = false) {
  const rows = ASSETS.map(({ coin, name }) => {
    const a = A(coin), r = a.risk, ctx = store.ctx.get(coin) || {};
    if (!r) return `<tr><td colspan="10" class="faint">${coin} — ${a.err ? esc(a.err) : 'reading order book…'}</td></tr>`;
    return `<tr class="go" data-go="m-${coin}">
      <td><div class="asset"><b>${coin}</b><small>${esc(name)}${a.elysium ? ' · HL + Elysium AMM' : ''}</small></div></td>
      <td class="num">${px(r.mid)}</td>
      <td class="num hide-s">${bpsFmt(r.spreadBps)}</td>
      <td class="num hide-s">${pct(r.sigma * Math.sqrt(1440), 2)}</td>
      <td class="num hide-s">${usd(r.bands.find(b => b.bps === 50)?.usd)}</td>
      <td class="num">${usd(r.chunk)}</td>
      <td class="num"><b>${pct(r.at(1e6).ltv)}</b></td>
      <td class="num hide-s">${pct(r.at(r.collateralCap).ltv)}</td>
      <td class="num hide-s">${usd(r.collateralCap)}</td>
      ${compact ? '' : `<td><span class="grade ${gradeCls(r.grade)}">${r.grade}</span></td>`}</tr>`;
  }).join('');
  return `<div class="scroll"><table><thead><tr><th>Market</th><th class="num">Mid</th><th class="num hide-s">Spread</th><th class="num hide-s">σ 1d</th><th class="num hide-s">Bids ±50bps</th><th class="num">Max chunk</th><th class="num">LTV $1M</th><th class="num hide-s" title="LTV for a position as large as the whole collateral cap">LTV at cap</th><th class="num hide-s">Collateral cap</th>${compact ? '' : '<th>Depth grade</th>'}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
function waterfall(r, size = UI.ref) {
  const x = r.at(size), wf = [
    { label: 'Collateral value', v: 1 }, { label: 'Liquidation bonus', v: -r.bonus }, { label: `Price impact of liquidating ${usd(Math.min(size, r.chunk))}`, v: -x.impact },
    { label: `${x.tail ? 'Worst 7-day fall' : `${store.cfg.z}σ move`} over ${Math.round(x.unwindMin)}m unwind · ${x.n} chunk${x.n > 1 ? 's' : ''}`, v: -Math.min(x.buffer, x.lt - x.ltv) },
    ...(x.lt - x.buffer > x.ltv + 1e-9 ? [{ label: `Protocol maximum (${pct(store.cfg.maxLtv, 0)})`, v: -(x.lt - x.buffer - x.ltv) }] : [])];
  let acc = 1;
  const rows = wf.map((w, i) => {
    const from = i === 0 ? 0 : acc + w.v, to = i === 0 ? 1 : acc; if (i) acc += w.v;
    return `<div class="row"><span>${esc(w.label)}</span><div class="track"><i class="${i ? 'neg' : ''}" style="left:${from * 100}%;width:${Math.max(0.3, (to - from) * 100)}%"></i></div><span class="num">${i ? '−' + pct(-w.v, 2) : '100%'}</span></div>`;
  }).join('');
  return `<div class="wf">${rows}<div class="row total"><span><b>LTV for a ${usd(size, 0)} position</b></span><div class="track"><i style="left:0;width:${x.ltv * 100}%"></i></div><span class="num"><b>${pct(x.ltv, 1)}</b></span></div></div>`;
}

/* ---------- fixed-limit lender vs Isobath ---------- */
const CMP_SIZES = [[1e5, '$100K'], [1e6, '$1M'], [1e7, '$10M'], [5e7, '$50M']];
const FIXED_LTV = 0.75;
function compareBlock() {
  const a = A('HYPE');
  if (!a?.book || !a.risk) return '<p class="faint" style="margin-top:22px">Reading the HYPE order book…</p>';
  const d = UI.cmp.depth / 100, S = UI.cmp.size;
  const r = d === 1 ? a.risk : computeRisk(a.book, a.candles, store.cfg, { depth: d, vol: 1 }, 1e5, a.c5);
  if (!r) return '';
  const x = r.at(S);
  const exitF = Math.max(0, x.lt - x.buffer);            // what the collateral fetches: after bonus, price impact and a 99% move during the sale
  const exit = S * exitF, fixedLoan = S * FIXED_LTV, isoLoan = S * x.ltv;
  const col = (name, loan, how) => {
    const short = Math.max(0, loan - exit), lf = loan / S;
    return `<div class="cmp-col"><h3>${name}</h3>
      <div class="big">${usd(loan)}</div><div class="small">lent against ${usd(S)} of HYPE · ${pct(lf, 1)} · ${how}</div>
      <div class="cmp-bar" role="img" aria-label="Loan ${usd(loan)} against a forced-sale value of ${usd(exit)}"><i class="ex" style="width:${exitF * 100}%"></i><i class="ln" style="width:${Math.min(lf, exitF) * 100}%"></i>${short > 0 ? `<i class="gap" style="left:${exitF * 100}%;width:${(lf - exitF) * 100}%"></i>` : ''}</div>
      <div class="cmp-verdict ${short > 0 ? 'liq' : 'ok'}">${short > 0 ? `Short ${usd(short)}: selling the HYPE can't repay the loan` : `Covered: selling the HYPE repays the loan`}</div></div>`;
  };
  const fixedShort = Math.max(0, fixedLoan - exit);
  const note = fixedShort > 0
    ? `With ${d < 1 ? `${Math.round((1 - d) * 100)}% of the book gone` : 'today’s book'}, ${usd(S)} of HYPE sold in a hurry fetches about <b>${usd(exit)}</b>. The fixed lender has already lent <b>${usd(fixedLoan)}</b>, so the last <b class="liq">${usd(fixedShort)}</b> becomes bad debt that its depositors pay for. Isobath lends ${usd(isoLoan)} and the sale still covers it.`
    : isoLoan > fixedLoan + 1
      ? `The book is deep enough here, so Isobath lends <b>more</b> than the fixed lender: ${usd(isoLoan)} instead of ${usd(fixedLoan)}. Now make the position bigger or thin out the book.`
      : `Both loans are covered here. Isobath already lends a bit less (${usd(isoLoan)}) because selling ${usd(S)} takes ${x.n} piece${x.n > 1 ? 's' : ''} and about ${Math.round(x.unwindMin)} minutes. Thin the book a little more and the fixed lender runs out of cover.`;
  return `<div class="cmp-cols">${col('Fixed-limit lender', fixedLoan, 'same limit in any market')}${col('Isobath', isoLoan, 'limit set by the live book')}</div>
    <div class="cmp-key" style="margin-top:12px"><span><i style="background:color-mix(in oklab,var(--bid) 38%,var(--sunk));border:1px solid var(--bid)"></i>what the HYPE fetches if it has to be sold now</span><span><i style="background:var(--ink)"></i>loan</span><span><i style="background:var(--liq)"></i>loan not covered</span></div>
    <p class="cmp-note">${note}</p>
    <p class="cmp-foot">Forced-sale value = collateral minus the ${pct(r.bonus, 0)} liquidator fee, the price impact of selling it piece by piece into the live HYPE book (Hyperliquid + Elysium AMM), and a 99% price move during the sale — the same model as Isobath's risk engine. "Fixed-limit lender" is an example with a ${pct(FIXED_LTV, 0)} limit set once by governance, not a specific protocol.</p>`;
}

/* ---------- home ---------- */
function homeView() {
  const f = store.focus;
  view.innerHTML = `${cineHtml('HYPE')}<section class="wrap plain" id="how">
    <ul class="trust">
      <li><b>Contracts source-verified</b><a href="#docs-contracts">See them</a></li>
      <li><b>Public bug bounty</b><a href="#docs-bounty">Rules</a></li>
      <li><b>Price oracle live on-chain</b><a href="#oracle">Check it</a></li>
      <li><b>Loan limits</b><span>Set live by order-book depth</span></li>
    </ul>
    <h2>How it works</h2>
    <ol class="plain-steps">
      <li><b>Bring HYPE to Elysium</b><p>Move your HYPE with the official Kinetiq bridge. It takes a couple of minutes.</p></li>
      <li><b>Put it up as collateral</b><p>One click turns HYPE into WHYPE, then you deposit it. It stays yours while the loan is healthy.</p></li>
      <li><b>Borrow USDC</b><p>Take dollars against it, up to 80% of its value. Repay any time and your HYPE comes back.</p></li>
    </ol>
    <figure class="howvid"><video controls playsinline preload="none" poster="media/how-to-borrow.jpg" src="media/how-to-borrow.mp4" aria-label="How to borrow on Isobath, one-minute step-by-step walkthrough without sound"></video>
      <figcaption>Watch the whole loan in one minute: bridge, connect, wrap, deposit, borrow, check your health, repay.</figcaption></figure>
    <div class="cta"><button class="btn blue" data-act="try">Connect wallet and try</button><a class="btn" href="#docs-start">Full step-by-step guide</a></div>
    <h2 style="margin-top:64px">Why Isobath</h2>
    <div class="why">
      <div><b>Smaller losses in a crash</b><p>When a loan has to be liquidated, Isobath sells only what the order book can take at a fair price, piece by piece. Big one-shot sales into a thin market are where borrowers lose the most.</p></div>
      <div><b>Limits that follow the market</b><p>Loan limits come from live order-book depth, not a fixed number. A deep market gets the full 80%; when the book thins out, new loans automatically become more conservative.</p></div>
      <div><b>Everything checkable</b><p>Open-source contracts, a price oracle anyone can read on Elysium, and live stats. Nothing on this site is simulated.</p></div>
    </div>
    <div class="cmp" id="compare">
      <h2>Same HYPE, two lenders.</h2>
      <p class="cmp-sub">A fixed-limit lender lends the same share whatever the market looks like. Isobath checks how much the order book can actually absorb. Pick a position size and thin out the book to see the difference, on today's live HYPE book.</p>
      <div class="cmp-tools">
        <div><span class="lbl2">HYPE put up as collateral</span><div class="seg" role="group" aria-label="Collateral size">${CMP_SIZES.map(([v, l]) => `<button data-cmpsize="${v}" aria-pressed="${UI.cmp.size === v}">${l}</button>`).join('')}</div></div>
        <div class="field"><label for="cmp-depth"><span>Order book still there</span><b class="n" id="cmp-depth-v">${UI.cmp.depth}%</b></label><input type="range" id="cmp-depth" data-cmp="depth" min="5" max="100" step="5" value="${UI.cmp.depth}"></div>
      </div>
      <div id="cmp"></div>
    </div>
    <p class="plain-why">Isobath is new. <a href="#docs-risks">Read the risks</a> and the <a href="#docs-faq">common questions</a> before your first loan, and start small.</p>
  </section><div class="wrap">
    <section class="hero">
      <div>
        <h2 style="font-size:clamp(32px,3.6vw,50px)">The live order book.</h2>
        <p class="lede">This is what sets the loan limits: how much each market can absorb right now near the current price. Deeper book, safer loans.</p>
        <div class="cta"><a class="btn solid" href="#markets">Open markets</a><a class="btn" href="#docs">Read the docs</a></div>
        <div class="facts" id="facts"></div>
      </div>
      <div class="chart-card">
        <div class="chart-head"><b class="n">Sounding</b><span class="faint" style="font-size:12.5px">bid depth ◂ mid ▸ ask depth</span><span class="grow"></span>
          <div class="seg" role="group" aria-label="Market">${ASSETS.map(a => `<button data-focus="${a.coin}" aria-pressed="${a.coin === f}">${a.coin}</button>`).join('')}</div></div>
        <div class="fig"><canvas id="snd" role="img" aria-label="Order book depth by distance from mid"></canvas></div>
      </div>
    </section>
  </div>
  <section class="wrap rule">
    <div class="kicker">How it works</div><h2 style="margin-bottom:22px">Three steps from order book to loan limit.</h2>
    <ol class="steps">
      <li><b>Measure the book.</b> Every few seconds Isobath reads how many dollars of bids sit within 0.1% to 5% of the price on Hyperliquid, plus Elysium AMM liquidity for HYPE.</li>
      <li><b>Size the liquidation.</b> A liquidation may sell only what the book absorbs at once. Bigger positions need more chunks and more time, so they carry more risk.</li>
      <li><b>Set the limit.</b> The LTV is what is left after the liquidator's bonus, the price impact and a volatility buffer for that unwind time. Thinner book, lower limit — automatically.</li>
    </ol>
    <div class="risk-box" style="margin-top:26px"><b>Status:</b> the depth oracle is live on Elysium; the HYPE market is open to everyone. Not financial advice · <a href="#docs-risks">read the risks</a>.</div>
  </section>
  <section class="wrap rule">
    <div class="split" style="align-items:end;margin-bottom:18px"><h2>The live risk sheet</h2><p class="sub" style="margin:0">Recomputed every few seconds from the book. Click a market for its full derivation and a stress lab.</p></div>
    <div id="sheet"></div>
  </section>
  <section class="wrap rule">
    <div class="split">
      <div><div class="kicker">How a loan limit is derived · <span id="wfCoin">${f}</span></div><h2>From a hundred cents to the LTV, line by line.</h2>
        <p class="sub" style="margin-top:14px">Every deduction is a measured quantity: the bonus liquidators are paid, the price impact of selling into the live book, and a volatility buffer for as long as it takes to unwind the position chunk by chunk. Bigger positions need more chunks, so they get a lower LTV — and a thinner book means more chunks for everyone.</p>
        <div class="seg" role="group" aria-label="Position size" style="margin-top:6px">${SIZES.map(([v, l]) => `<button data-ref="${v}" aria-pressed="${UI.ref === v}">${l}</button>`).join('')}</div></div>
      <div id="wf"></div>
    </div>
  </section>
  <section class="wrap rule">
    <div class="three">
      <div><span class="tag live">Live today</span><h3 style="margin-top:10px">Keeper-signed depth reports</h3><p>Hyperliquid's public book is read off-chain, reduced to a compact report (price, σ, bid depth per band) and signed for <span class="n">KeeperDepthSource</span>.</p></div>
      <div><span class="tag next">At precompile launch</span><h3 style="margin-top:10px">Contracts read the book directly</h3><p>Elysium's HyperCore read precompile exposes depth within ±bps and expected slippage per size. <span class="n">PrecompileDepthSource</span> swaps in; the risk engine does not change.</p></div>
      <div><span class="tag live">Live, read-only</span><h3 style="margin-top:10px">Credit from Hyperliquid accounts</h3><p>Underwriting reads a trader's HyperCore positions and haircuts them by the depth they would have to exit through.</p></div>
    </div>
  </section>`;
  bindCanvas($('#snd'), () => sounding($('#snd'), { book: A(store.focus).book, risk: A(store.focus).risk, maxBps: store.focus === 'HYPE' ? 600 : 300, cfg: store.cfg, hover: UI.hover }));
  homeUpdate(); startCine();
}
function homeUpdate() {
  const a = A(store.focus), r = a.risk;
  cineUpdate('HYPE', A('HYPE')?.risk);
  const c = $('#snd'); if (c) sounding(c, { book: a.book, risk: r, maxBps: store.focus === 'HYPE' ? 600 : 300, cfg: store.cfg, hover: UI.hover });
  $('#facts') && ($('#facts').innerHTML = r ? [
    [`${store.focus} LTV · $1M`, pct(r.at(1e6).ltv)], [`LTV at the ${usd(r.collateralCap)} cap`, pct(r.at(r.collateralCap).ltv)], ['Max liquidation chunk', usd(r.chunk)],
  ].map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('') : '<div class="faint">Reading the book…</div>');
  $('#sheet') && ($('#sheet').innerHTML = riskTable());
  $('#cmp') && ($('#cmp').innerHTML = compareBlock());
  if ($('#wf')) { $('#wfCoin').textContent = store.focus; $('#wf').innerHTML = r ? waterfall(r) : ''; }
}

/* ---------- markets ---------- */
function marketsView() {
  view.innerHTML = `<div class="wrap">
    <div class="split" style="align-items:end;margin-bottom:22px"><h1 style="font-size:clamp(34px,4vw,52px)">Markets</h1>
      <p class="sub" style="margin:0">Each market is an isolated pool: one collateral, USDC debt. Its risk parameters are a function of live depth, not a governance vote per asset.</p></div>
    ${riskTable()}
    <p class="note">σ 1d: realised volatility of 1-minute returns over 24h, annualised to a day. Bids ±50bps: resting bid notional within 0.5% of mid${A('HYPE').elysium ? ', plus Elysium AMM depth for HYPE' : ''}. Methodology on the <a href="#protocol">protocol page</a>.</p>
  </div>`;
}

/* ---------- market detail ---------- */
function marketView() {
  const coin = store.focus;
  view.innerHTML = `<div class="wrap">
    <div class="mhead"><div><div class="kicker"><a href="#markets">Markets</a> / ${coin}-USDC isolated market</div><h1 style="font-size:clamp(32px,4vw,50px)">${coin} <span class="sub" style="font-weight:300">collateral</span></h1></div><div class="kv" id="mkv"></div></div>
    <div class="mgrid">
      <div style="display:grid;gap:20px">
        <div class="chart-card"><div class="chart-head"><b class="n">Sounding</b><span class="legend"><span><i style="background:var(--bid)"></i>bids</span>${A(coin).elysium ? '<span><i style="background:var(--bidSoft);border:1px solid var(--bid)"></i>+ Elysium AMM (in-range estimate)</span>' : ''}<span><i style="background:var(--ask)"></i>asks</span><span><i style="background:var(--liq)"></i>liquidation</span></span><span class="grow"></span>
          <div class="seg" role="group" aria-label="Depth range">${[100, 300, 600].map(v => `<button data-maxbps="${v}" aria-pressed="${UI.maxBps === v}">±${v}</button>`).join('')}</div></div>
          <div class="fig"><canvas id="snd"></canvas></div></div>
        <div class="split">
          <div class="panel"><header><h3>Impact and LTV by size</h3><span class="legend"><span><i style="background:var(--bid)"></i>impact</span><span><i style="background:var(--ink)"></i>LTV</span></span></header><div class="fig short"><canvas id="imp"></canvas></div></div>
          <div class="panel"><header><h3>Derivation</h3><div class="seg" role="group" aria-label="Position size">${SIZES.map(([v, l]) => `<button data-ref="${v}" aria-pressed="${UI.ref === v}">${l}</button>`).join('')}</div></header><div class="body" id="wf"></div></div>
        </div>
        <div class="panel"><header><h3>Stress lab</h3><button class="btn" data-act="resetcfg" style="min-height:30px">Reset</button></header><div class="body">
          <div class="lab">
            ${slider('depth', 'Book depth', 10, 200, 100, '%')}${slider('vol', 'Volatility', 50, 400, 100, '%')}
            ${slider('bonusBps', 'Liq. bonus', 100, 1500, store.cfg.bonusBps, 'bps')}${slider('horizonMin', 'Horizon', 5, 240, store.cfg.horizonMin, 'min')}${slider('kappa', 'κ book share', 5, 100, store.cfg.kappa * 100, '%')}
          </div>
          <div id="stress" style="margin-top:14px"></div></div></div>
        <div class="panel"><header><h3>Oracle composer</h3><span class="faint n" style="font-size:12px">what the keeper signs</span></header><div class="body" id="orc"></div></div>
      </div>
      <aside class="panel" id="desk"></aside>
    </div></div>`;
  const draw = () => { const a = A(coin); sounding($('#snd'), { book: a.book, risk: a.risk, maxBps: UI.maxBps, cfg: store.cfg, hover: UI.hover }); };
  bindCanvas($('#snd'), draw);
  const o = new ResizeObserver(() => { const a = A(coin); impactCurve($('#imp'), { book: a.book, risk: a.risk, cfg: store.cfg }); }); o.observe($('#imp')); ro.add(o);
  marketUpdate();
}
const slider = (k, label, min, max, val, unit) => `<div class="field"><label for="s-${k}"><span>${label}</span><b class="n" id="v-${k}">${val}${unit}</b></label><input type="range" id="s-${k}" data-stress="${k}" min="${min}" max="${max}" value="${val}" data-unit="${unit}"></div>`;
const stressState = { depth: 100, vol: 100 };
function marketUpdate() {
  const coin = store.focus, a = A(coin), r = a.risk, ctx = store.ctx.get(coin) || {};
  if (!$('#mkv')) return;
  $('#mkv').innerHTML = [['Mid', px(r?.mid)], ['Mark', px(ctx.mark)], ['Oracle', px(ctx.oracle)], ['Funding 1h', ctx.funding != null ? pct(ctx.funding, 4) : '—'],
    ['Open interest', ctx.oi != null && r ? usd(ctx.oi * r.mid) : '—'], ['24h volume', usd(ctx.dayVol)], ['Updated', a.updated ? ago(a.updated) + ' ago' : '—']]
    .map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');
  sounding($('#snd'), { book: a.book, risk: r, maxBps: UI.maxBps, cfg: store.cfg, hover: UI.hover });
  impactCurve($('#imp'), { book: a.book, risk: r, cfg: store.cfg });
  $('#wf').innerHTML = r ? waterfall(r) + `<div style="margin-top:12px">${[['Liquidation threshold', pct(r.at(UI.ref).lt, 2)], ['Max chunk (κ × bids within ½ bonus)', usd(r.chunk)], ['Impact of one chunk', bpsFmt(r.impactBps)], ['σ per minute', bpsFmt(r.sigma * 1e4)], ['Hourly liquidation capacity', usd(r.hourly)], ['Collateral cap', usd(r.collateralCap)], ['Borrow cap', usd(r.borrowCap)]].map(([k, v]) => `<div class="line"><span>${k}</span><b>${v}</b></div>`).join('')}</div>` : '<p class="faint">Reading the book…</p>';
  // stress
  if (a.book && $('#stress')) {
    const s = computeRisk(a.book, a.candles, store.cfg, { depth: stressState.depth / 100, vol: stressState.vol / 100 }, 1e5, a.c5);
    const p = chain.positions[coin], hf = p && p.debt ? health(p.coll, s.mid, p.debt, s) : null;
    $('#stress').innerHTML = `<div class="cards"><div><small>Stressed LTV · $1M</small><b>${pct(s.at(1e6).ltv)}</b></div><div><small>Stressed LTV at cap</small><b>${pct(s.at(s.collateralCap).ltv)}</b></div><div><small>Collateral cap</small><b>${usd(s.collateralCap)}</b></div><div><small>${hf != null ? 'Your health, stressed' : 'Borrow cap'}</small><b class="${hf != null && hf < 1 ? 'liq' : ''}">${hf != null ? hf.toFixed(2) : usd(s.borrowCap)}</b></div></div>
      <p class="note">${stressState.depth < 100 ? `With ${100 - stressState.depth}% of the book gone, ` : stressState.vol !== 100 ? `At ${stressState.vol}% of today's volatility, ` : 'Move the sliders: '}a $10M position would get ${pct(s.at(1e7).ltv)} instead of ${pct(r.at(1e7).ltv)}, and the market would accept ${usd(s.collateralCap)} of collateral instead of ${usd(r.collateralCap)}. Static-LTV lenders keep lending into a thinner book; Isobath tightens automatically.${hf != null && hf < 1 ? ' <b class="liq">Your position would be liquidatable.</b>' : ''}</p>`;
  }
  // oracle composer (don't rebuild under the user's cursor)
  if (a.book && $('#orc') && !$('#orc').contains(document.activeElement)) $('#orc').innerHTML = oracleBlock(coin);
  desk();
}

function oracleBlock(coin) {
  const a = A(coin), cfg = UI.oracle, mid = midOf(a.book);
  const vals = { mid, twap: twap(a.candles, cfg.windowMin), vwap: vwap(a.candles, cfg.windowMin), dwp: dwp(a.book, cfg.bandBps, mid) };
  const rep = report(coin, { book: a.book, candles: a.candles, c5: a.c5 }, a.risk, cfg);
  return `<div class="split" style="gap:20px"><div>
      <div class="field"><label for="om">Method</label><select id="om" data-oracle="method">${Object.entries(METHODS).map(([k, m]) => `<option value="${k}" ${cfg.method === k ? 'selected' : ''}>${m.label}</option>`).join('')}</select></div>
      <div class="field"><label for="ow"><span>Window (TWAP/VWAP)</span><b class="n">${cfg.windowMin} min</b></label><input type="range" id="ow" data-oracle="windowMin" min="1" max="240" value="${cfg.windowMin}"></div>
      <div class="field"><label for="ob"><span>Band (depth-weighted)</span><b class="n">±${cfg.bandBps} bps</b></label><input type="range" id="ob" data-oracle="bandBps" min="5" max="300" value="${cfg.bandBps}"></div>
      ${Object.entries(vals).map(([k, v]) => `<div class="line"><span>${METHODS[k].label}${k === cfg.method ? ' ◂' : ''}</span><b>${px(v)} <span class="faint">${k === 'mid' ? '' : (((v - mid) / mid) * 1e4 >= 0 ? '+' : '') + (((v - mid) / mid) * 1e4).toFixed(1) + 'bps'}</span></b></div>`).join('')}
      <p class="note">${esc(METHODS[cfg.method].describe)} Reading this on-chain costs one view call against the report already stored by the keeper, or one precompile call once it ships.</p></div>
    <div><div class="field"><label><span>Report (EIP-712 payload for KeeperDepthSource)</span><button class="btn" data-copy="report" style="min-height:26px;padding:0 8px">Copy</button></label><pre id="report">${esc(JSON.stringify(rep, null, 2))}</pre></div></div></div>`;
}

// While a wallet action is pending, every redraw keeps the action buttons disabled and the step message visible.
function lockDesk() {
  const e = $('#err');
  if (!UI.busy) { if (e && UI.lastErr && !e.textContent) e.textContent = UI.lastErr; return; }   // the last error survives redraws
  document.querySelectorAll('[data-do]').forEach(b => { b.disabled = true; });
  if (e) e.textContent = UI.busyMsg;
}

/* ---------- what this wallet may borrow ----------
   Uses the live risk parameters (never the stress-lab sliders), the on-chain oracle price when it is known,
   and a 2% margin, because the contract decides with engine.quote() and the client model is only an estimate
   (bounty report, RoadtoRich). */
function borrowRisk(coin) {
  const a = A(coin); if (!a?.book) return a?.risk || null;
  const same = Object.keys(RISK).every(k => store.cfg[k] === RISK[k]);
  return same ? a.risk : computeRisk(a.book, a.candles, RISK, { depth: 1, vol: 1 }, 1e5, a.c5);
}
function maxBorrow(coin, p) {
  if (p && Number.isFinite(p.maxBorrowChain)) return p.maxBorrowChain;   // engine.quote() at the oracle price
  const r = borrowRisk(coin); if (!r || !p) return null;
  const price = (coin === 'HYPE' && keeperStatus.onchainPrice) || r.mid, v = p.coll * price;
  return Math.max(0, v * r.at(Math.max(1, v)).ltv * 0.98 - p.debt);
}
function depLimit(p, sym) {
  const roomTok = Number.isFinite(p.collRoomUsd) && p.oraclePrice > 0 ? p.collRoomUsd / p.oraclePrice : Infinity;
  if (roomTok < p.collWallet) return { max: roomTok, msg: `The market can take at most ${fmtTok(roomTok, sym)} more collateral during the launch caps.` };
  return { max: p.collWallet, msg: p.collWallet > 0 ? `You only have ${fmtTok(p.collWallet, sym)} in your wallet.` : 'You have no WHYPE yet: do step 1 first.' };
}
const repayAllBtn = () => `<button class="btn" data-do="repayAll" style="width:100%;margin:-4px 0 12px">Repay everything (interest included)</button>`;

/* ---------- simple lend page ---------- */
function lendView() {
  view.innerHTML = `<div class="wrap bw">
    <h1>Lend USDC, earn the borrow interest.</h1>
    <p class="lede2">Supply USDC to the HYPE market. Borrowers pay interest and all of it goes to lenders, with no protocol fee. You can withdraw any time, except the part that is lent out at that moment: it comes back as borrowers repay.</p>
    <div class="bw-grid">
      <section class="panel bw-card" id="ld" aria-live="polite"></section>
      <aside class="bw-side"><div class="panel" id="ldside"></div>
        <p>Lenders carry the risk of bad debt if a liquidation cannot cover a loan. <a href="#docs-risks">Read the risks</a> and start small. Charts and the stress lab are in the <a href="#m-HYPE">advanced view</a>.</p></aside>
    </div></div>`;
  lendUpdate();
}
function lendUpdate() {
  const el = $('#ld'); if (!el) return;
  const keep = Object.fromEntries([...el.querySelectorAll('input[id^="a-"]')].map(i => [i.id, i.value]));
  const focusId = el.contains(document.activeElement) ? document.activeElement.id : null;
  const mk = marketOf('HYPE'), p = chain.positions.HYPE, side = $('#ldside');
  if (side) side.innerHTML = [['Lender APY', p ? pct(Math.expm1(p.borrowApr * p.utilisation), 2) : '—'], ['Borrowers pay', p ? pct(p.borrowApr, 2) + ' a year' : '—'],
    ['Utilisation', p ? pct(p.utilisation) : '—'], ['Market supplied', p ? usd(p.totalAssets) : '—'], ['Lent out now', p ? usd(p.totalDebt) : '—']]
    .map(([k, v]) => `<div class="line"><span>${k}</span><b>${v}</b></div>`).join('');
  if (!mk?.market) { el.innerHTML = `<div class="bw-step"><p>The HYPE market is not available right now.</p></div>`; return; }
  if (!chain.account) { el.innerHTML = `<div class="bw-step now"><p style="margin:0 0 14px">Connect a wallet on Elysium to supply USDC. Nothing is sent until you confirm in your wallet.</p><button class="btn solid" data-act="wallet" style="width:100%;min-height:46px;display:flex;align-items:center;justify-content:center">Connect wallet</button></div>`; return; }
  if (!p) { el.innerHTML = `<div class="bw-step"><p class="faint">${chain.err ? esc(chain.err) : 'Reading your wallet on Elysium…'}</p></div>`; return; }
  const wU = chain.wallet?.USDC || 0, cash = Math.max(0, p.totalAssets - p.totalDebt), canOut = Math.min(p.supplied, cash);
  el.innerHTML = `<div class="bw-loan" style="margin:18px 22px"><div class="line"><span>You have supplied</span><b class="bw-big">${usd(p.supplied)}</b></div>
      <div class="line"><span>Earning now</span><b>${pct(Math.expm1(p.borrowApr * p.utilisation), 2)} a year</b></div></div>
    <div class="bw-step now">${act('supply', 'Supply USDC', `wallet ${usd(wU)}`, Number.isFinite(p.supplyRoom) && p.supplyRoom < wU ? { max: p.supplyRoom, msg: `The market can take at most ${usdc2(p.supplyRoom)} more during the launch caps.` } : { max: wU, msg: wU > 0 ? `You only have ${usdc2(wU)} in your wallet.` : 'You have no USDC on Elysium in this wallet.' })}</div>
    <div class="bw-step">${act('withdrawSupply', 'Withdraw USDC', `supplied ${usd(p.supplied)}`, { max: canOut, msg: p.supplied <= 0 ? 'This wallet has nothing supplied.' : canOut < p.supplied ? `You can withdraw at most ${usdc2(canOut)} right now: the rest is lent out and comes back as borrowers repay.` : `You can withdraw at most ${usdc2(canOut)}.` })}</div>
    <div class="err" id="err" role="alert" style="margin:0 22px 14px"></div>`;
  for (const [id, v] of Object.entries(keep)) { const i = document.getElementById(id); if (i) { i.value = v; if (v) checkAmount(i); } }
  if (focusId) { const f = document.getElementById(focusId); if (f) f.focus(); }
  lockDesk();
}

/* ---------- simple borrow page: one screen, three steps ---------- */
function borrowView() {
  const r = A('HYPE')?.risk;
  view.innerHTML = `<div class="wrap bw">
    <h1>Borrow USDC against your HYPE.</h1>
    <p class="lede2">Three steps, each one a transaction you sign in your wallet. Your HYPE stays yours while the loan is healthy, and you can repay any time.</p>
    <div class="bw-grid">
      <section class="panel bw-card" id="bw" aria-live="polite"></section>
      <aside class="bw-side"><div class="panel" id="bwside"></div>
        <div class="bw-gift"><b>Thank-you reward.</b> The first 10 borrowers who borrow at least 10 USDC and keep the loan open 24 hours get 10 USDC from the team. Details on X, <a href="https://x.com/useisobath" target="_blank" rel="noopener">@useisobath</a>.</div>
        <p>New here? <a href="#docs-start">Bridge HYPE to Elysium first</a>. Want the charts, the stress lab or the lend tab? <a href="#m-HYPE">Open the advanced view</a>. <a href="#docs-risks">Read the risks</a>.</p></aside>
    </div></div>`;
  borrowUpdate();
}
function borrowUpdate() {
  const el = $('#bw'); if (!el) return;
  const keep = Object.fromEntries([...el.querySelectorAll('input[id^="a-"]')].map(i => [i.id, i.value]));
  const focusId = el.contains(document.activeElement) ? document.activeElement.id : null;
  UI.bwExit = !!el.querySelector('details.bw-loan[open]') || UI.bwExit;
  const r = A('HYPE')?.risk, mk = marketOf('HYPE'), p = chain.positions.HYPE, sym = 'WHYPE';
  const side = $('#bwside');
  if (side) side.innerHTML = [['HYPE price', r ? px(r.mid) : '…'], ['Borrow limit (small loans)', r ? pct(r.at(1e3).ltv, 0) + ' of your HYPE' : '…'],
    ['Borrow rate', p ? pct(p.borrowApr, 2) + ' a year' : '—'], ['USDC available to borrow', p ? usd(Math.max(0, p.totalAssets - p.totalDebt)) : '—']]
    .map(([k, v]) => `<div class="line"><span>${k}</span><b>${v}</b></div>`).join('');
  const steps = ['Turn HYPE into WHYPE', 'Deposit WHYPE', 'Borrow USDC'];
  const row = (n, state, status, inner = '') => `<div class="bw-step ${state}"><button data-bwstep="${n}" aria-expanded="${!!inner}"><span class="bw-num">${state === 'done' ? '✓' : n}</span><span class="bw-t">${steps[n - 1]}</span><span class="bw-s">${status}</span></button>${inner ? `<div class="bw-in">${inner}</div>` : ''}</div>`;
  if (!mk?.market) { el.innerHTML = `<div class="bw-step"><p>The HYPE market is not available right now.</p></div>`; return; }
  if (!chain.account) {
    el.innerHTML = `<div class="bw-step now"><p style="margin:0 0 14px">Connect a wallet on Elysium to start. It takes a few seconds and nothing is sent until you confirm each step.</p><button class="btn solid" data-act="wallet" style="width:100%;min-height:46px;display:flex;align-items:center;justify-content:center">Connect wallet</button></div>`
      + steps.map((_, i) => row(i + 1, 'todo', '')).join('');
    return;
  }
  if (!p) { el.innerHTML = `<div class="bw-step"><p class="faint">${chain.err ? esc(chain.err) : 'Reading your wallet on Elysium…'}</p></div>`; return; }
  const hype = chain.wallet?.HYPE || 0, canWrap = Math.max(0, hype - GAS_RESERVE_HYPE), cash = Math.max(0, p.totalAssets - p.totalDebt);
  const ltvOf = usdV => (r ? r.at(Math.max(1, usdV)).ltv : 0);
  const pxNow = p.oraclePrice || (r ? r.mid : 0), collUsd = p.coll * pxNow;
  const maxB = maxBorrow('HYPE', p), canB = maxB == null ? null : Math.min(maxB, cash);
  const done = [p.collWallet > 0 || p.coll > 0, p.coll > 0, p.debt > 0];
  const auto = done[0] ? (done[1] ? 3 : 2) : 1;
  const open = UI.bwOpen || auto;
  const potential = r ? (canWrap + p.collWallet + p.coll) * r.mid : 0;
  const inner1 = canWrap <= 0
    ? `<p style="margin:0">Your wallet has no spare HYPE on Elysium. <a href="#docs-start">Bridge HYPE from Hyperliquid</a> first, then come back here.</p>`
    : act('wrap', 'Wrap HYPE', `wallet ${fmtTok(hype, 'HYPE')}`, { max: canWrap, msg: `You can wrap at most ${fmtTok(canWrap, 'HYPE')}: about ${GAS_RESERVE_HYPE} HYPE stays for gas.` })
      + `<p class="note">WHYPE is HYPE in token form, 1:1, and turns back any time. Keep about ${GAS_RESERVE_HYPE} HYPE for gas.${r ? ` With all your HYPE you could borrow about <b>${usd(Math.max(0, potential * ltvOf(potential) - p.debt))}</b>.` : ''}</p>`;
  const inner2 = act('deposit', 'Deposit WHYPE', `wallet ${fmtTok(p.collWallet, sym)}`, depLimit(p, sym))
    + `<p class="note">This is your collateral. It stays yours: you take it back after you repay.</p>`;
  const inner3 = canB == null ? '<p class="faint">Reading the order book…</p>'
    : act('borrow', 'Borrow USDC', `up to ${usd(floor2(canB))}`, { max: canB, msg: p.coll <= 0 ? 'Deposit WHYPE first (step 2).' : floor2(canB) <= 0 ? 'Nothing to borrow right now.' : `You can borrow at most about ${usdc2(canB)} right now${cash < maxB ? ': the rest of the market is already lent out' : ''}.` })
      + `<p class="note">Borrowing less than the maximum keeps a safety margin if HYPE falls.</p>`;
  const status = [
    done[0] ? `${fmtTok(p.collWallet + p.coll, sym)}` : `${fmtTok(hype, 'HYPE')} in wallet`,
    done[1] ? `${fmtTok(p.coll, sym)} · ${usd(collUsd)}` : done[0] ? 'ready' : '',
    done[2] ? `${usd(p.debt)} borrowed` : done[1] ? `up to ${usd(floor2(canB || 0))}` : '',
  ];
  const lp = r && p.debt ? liqPrice(p.coll, p.debt, r, pxNow) : null;
  const loan = p.debt > 0 ? `<div class="bw-loan"><div class="line"><span>Your loan</span><b class="bw-big">${usd(p.debt)}</b></div>
      <div class="line"><span>Collateral</span><b>${fmtTok(p.coll, sym)} · ${usd(collUsd)}</b></div>
      <div class="line"><span>Health</span><b class="${p.health < 1.1 ? 'liq' : ''}">${isFinite(p.health) ? p.health.toFixed(2) : '—'}${p.health < 1.1 ? ' · add WHYPE or repay' : ' · safe above 1.00'}</b></div>
      <div class="line"><span>Liquidated if HYPE falls to</span><b>${lp ? px(lp) : '—'}</b></div>
      <div style="margin-top:14px">${act('repay', 'Repay USDC', `wallet ${usd(chain.wallet?.USDC || 0)}`, { max: Math.min(chain.wallet?.USDC || 0, p.debt * 1.01 + 0.01), msg: (chain.wallet?.USDC || 0) < p.debt ? `You only have ${usdc2(chain.wallet?.USDC || 0)} in your wallet.` : `Your loan is about ${usd(p.debt)}. To close it completely, use Repay everything.` })}${repayAllBtn()}</div></div>`
    : p.coll > 0 || (chain.wallet?.WHYPE || 0) > 0 ? `<details class="bw-loan"${p.debt <= 0 && UI.bwExit ? ' open' : ''}><summary>Done? Take your HYPE back</summary>
        <p class="note" style="margin:12px 0 10px">Two steps: withdraw your WHYPE from the market, then turn it back into HYPE.</p>
        ${p.coll > 0 ? act('withdraw', 'Withdraw WHYPE', `deposited ${fmtTok(p.coll, sym)}`, { max: p.coll, msg: `You can withdraw at most ${fmtTok(p.coll, sym)}.` }) : '<p class="note">WHYPE withdrawn ✓</p>'}
        ${act('unwrap', 'Unwrap WHYPE into HYPE', `wallet ${fmtTok(chain.wallet?.WHYPE || 0, 'WHYPE')}`, { max: chain.wallet?.WHYPE || 0, msg: (chain.wallet?.WHYPE || 0) > 0 ? `You only have ${fmtTok(chain.wallet?.WHYPE || 0, 'WHYPE')} in your wallet.` : 'Withdraw your WHYPE first.' })}</details>` : '';
  el.innerHTML = [inner1, inner2, inner3].map((inn, i) => row(i + 1, done[i] && open !== i + 1 ? 'done' : open === i + 1 ? 'now' : 'todo', status[i], open === i + 1 ? inn : '')).join('')
    + loan + `<div class="err" id="err" role="alert" style="margin:0 22px 14px"></div>`;
  for (const [id, v] of Object.entries(keep)) { const i = document.getElementById(id); if (i) { i.value = v; if (v) checkAmount(i); } }
  if (focusId) { const f = document.getElementById(focusId); if (f) { f.focus(); if (f.setSelectionRange && f.value) f.setSelectionRange(f.value.length, f.value.length); } }
  lockDesk();
}

/* ---------- lending desk (on-chain only) ---------- */
function desk() {
  const el = $('#desk'); if (!el) return;
  const coin = store.focus, r = A(coin).risk, mk = marketOf(coin);
  if (!mk?.market) {
    el.innerHTML = `<header><h3>Lending desk</h3><span class="tag next">Not deployed</span></header>
      <div class="body"><p>The ${coin} market contract is not deployed on Elysium yet, so there is nothing to deposit into or borrow from.</p>
      <p class="note">This desk only ever shows your real balances and sends real transactions from your wallet. It opens as soon as the <span class="n">IsobathMarket</span> address for ${coin} is published.</p>
      ${r ? `<div class="line"><span>LTV it would offer on $1M</span><b>${pct(r.at(1e6).ltv)}</b></div><div class="line"><span>Collateral cap from today's book</span><b>${usd(r.collateralCap)}</b></div>` : ''}</div>`;
    return;
  }
  const keep = Object.fromEntries([...el.querySelectorAll('input[id^="a-"]')].map(i => [i.id, i.value]));
  const focusId = el.contains(document.activeElement) ? document.activeElement.id : null;
  const p = chain.positions[coin], sym = mk.collateralSymbol || coin;
  const cash = p ? Math.max(0, p.totalAssets - p.totalDebt) : 0;   // USDC sitting in the market, free to leave
  const tabs = [['borrow', 'Borrow'], ['supply', 'Lend USDC'], ['manage', 'Position']];
  let body = '';
  if (!chain.account) body = `<p>Connect a wallet on Elysium to lend or borrow.</p><button class="btn solid" data-act="wallet" style="width:100%">Connect wallet</button>`;
  else if (!p) body = `<p class="faint">${chain.err ? esc(chain.err) : 'Reading your position on Elysium…'}</p>`;
  else if (UI.tab === 'borrow') {
    const maxB = maxBorrow(coin, p);
    const hype = chain.wallet?.HYPE || 0;
    const canWrap = Math.max(0, hype - GAS_RESERVE_HYPE);
    const wrap = sym === 'WHYPE' ? `${act('wrap', 'Wrap HYPE into WHYPE', `wallet ${hype.toLocaleString('en-US', { maximumFractionDigits: 4 })} HYPE`, { max: canWrap, msg: `You can wrap at most ${fmtTok(canWrap, 'HYPE')}: about ${GAS_RESERVE_HYPE} HYPE stays unwrapped for gas.` })}<p class="note" style="margin:-4px 0 14px">Collateral must be WHYPE. Wrapping is 1:1 and reversible; keep about 0.01 HYPE for gas. New here? <a href="#docs-start">Get started</a>.</p>` : '';
    body = `${wrap}${act('deposit', `Deposit ${sym}`, `wallet ${p.collWallet.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${sym}`, depLimit(p, sym))}${act('borrow', 'Borrow USDC', maxB == null ? 'reading market depth…' : `about ${usd(maxB)} available`, maxB == null ? null : (() => { const m = Math.min(maxB, cash), lim = floor2(m); return { max: m, msg: lim <= 0 ? (p.coll > 0 ? 'Nothing to borrow right now.' : `Deposit ${sym} first, then you can borrow.`) : `You can borrow at most about ${usdc2(lim)} right now${cash < maxB ? ': the rest of the market is already lent out' : ''}.` }; })())}`;
  } else if (UI.tab === 'supply') {
    const wUsdc = chain.wallet?.USDC || 0, canOut = Math.min(p.supplied, cash);
    body = `${act('supply', 'Supply USDC', `wallet ${usd(wUsdc)}`, Number.isFinite(p.supplyRoom) && p.supplyRoom < wUsdc ? { max: p.supplyRoom, msg: `The market can take at most ${usdc2(p.supplyRoom)} more during the launch caps.` } : { max: wUsdc, msg: `You only have ${usdc2(wUsdc)} in your wallet.` })}${act('withdrawSupply', 'Withdraw USDC', `supplied ${usd(p.supplied)}`, { max: canOut, msg: p.supplied <= 0 ? 'This wallet has nothing supplied. Switch to the wallet you supplied from.' : canOut < p.supplied ? `You can withdraw at most ${usdc2((canOut))} right now: the rest is lent out and comes back as borrowers repay.` : `You can withdraw at most ${usdc2((canOut))}.` })}
      <div class="line"><span>Utilisation</span><b>${pct(p.utilisation)}</b></div><div class="line"><span>Supply APR · APY</span><b>${pct(p.borrowApr * p.utilisation, 2)} · ${pct(Math.expm1(p.borrowApr * p.utilisation), 2)}</b></div><div class="line"><span>Borrow APR · APY</span><b>${pct(p.borrowApr, 2)} · ${pct(Math.expm1(p.borrowApr), 2)}</b></div><p class="note">Lenders earn the whole borrow interest (no protocol fee): supply APR = borrow APR × utilisation. APY assumes interest compounds often; it compounds at every market interaction.</p>`;
  } else {
    const wU = chain.wallet?.USDC || 0, wW = chain.wallet?.WHYPE || 0, repMax = p.debt > 0 ? Math.min(wU, p.debt * 1.01 + 0.01) : 0;
    body = `${act('repay', 'Repay USDC', `debt ${usd(p.debt)}`, { max: repMax, msg: p.debt <= 0 ? 'You have no loan to repay.' : wU < p.debt ? `You only have ${usdc2(wU)} in your wallet.` : `Your loan is about ${usd(p.debt)}. To close it completely, use Repay everything.` })}${p.debt > 0 ? repayAllBtn() : ''}${act('withdraw', `Withdraw ${sym}`, `collateral ${p.coll.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${sym}`, { max: p.coll, msg: p.coll <= 0 ? `You have no ${sym} deposited.` : `You can withdraw at most ${fmtTok(p.coll, sym)}${p.debt > 0 ? ', and less while you have a loan open' : ''}.` })}${sym === 'WHYPE' ? act('unwrap', 'Unwrap WHYPE into HYPE', `wallet ${wW.toLocaleString('en-US', { maximumFractionDigits: 4 })} WHYPE`, { max: wW, msg: `You only have ${fmtTok(wW, 'WHYPE')} in your wallet.` }) : ''}`;
  }
  const lp = r && p && p.debt ? liqPrice(p.coll, p.debt, r, r.mid) : null;
  const beta = p && !p.open;
  el.innerHTML = `<header><h3>Lending desk</h3><span class="tag ${beta ? 'sim' : 'live'}">${beta ? 'Private beta' : 'On-chain'}</span></header>
    ${beta ? `<div class="risk-box" style="margin:12px 16px 0;font-size:13px">Guarded beta with the founder's own funds: allow-listed wallets only, max ${usd(p.supplyCap)} supplied and ${usd(p.collateralCapUsd)} of collateral. Not externally audited.${p.allowed ? '' : ' <b>Your wallet is not allow-listed.</b>'}</div>` : p && p.supplyCap < 1e9 ? `<div class="risk-box" style="margin:12px 16px 0;font-size:13px">Launch caps: at most ${usd(p.supplyCap)} supplied and ${usd(p.collateralCapUsd)} of collateral in total, raised gradually. <a href="#docs-risks">Read the risks</a> before depositing.</div>` : ''}
    ${chain.account ? `<div class="tabs" role="tablist">${tabs.map(([k, l]) => `<button role="tab" data-tab="${k}" aria-selected="${UI.tab === k}">${l}</button>`).join('')}</div>` : ''}
    <div class="body">${body}<div class="err" id="err" role="alert"></div>
      ${p ? `<div class="line"><span>Your collateral</span><b>${p.coll.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${sym} · ${usd(r ? p.coll * r.mid : null)}</b></div>
      <div class="line"><span>Your debt</span><b>${usd(p.debt)}</b></div>
      <div class="line"><span>Health (contract)</span><b class="${p.health < 1.1 ? 'liq' : ''}">${isFinite(p.health) ? p.health.toFixed(2) : '—'}</b></div>
      <div class="line"><span>Liquidation price</span><b>${lp ? px(lp) : '—'}</b></div>
      <div class="line"><span>Market supplied / borrowed</span><b>${usd(p.totalAssets)} / ${usd(p.totalDebt)}</b></div>` : ''}
      <p class="note">Market <a href="${ELYSIUM.explorer}/address/${mk.market}" target="_blank" rel="noopener" class="n">${short(mk.market)}</a>. Every action is a transaction you sign in your wallet.</p></div>`;
  for (const [id, v] of Object.entries(keep)) { const i = document.getElementById(id); if (i) { i.value = v; if (v) checkAmount(i); } }
  if (focusId) { const f = document.getElementById(focusId); if (f) { f.focus(); if (f.setSelectionRange && f.value) f.setSelectionRange(f.value.length, f.value.length); } }
  lockDesk();
}
// lim: { max, msg } — the most this wallet can do right now; above it the field turns red and the button locks
const act = (k, label, hint, lim) => `<div class="field"><label for="a-${k}"><span>${label}</span><span class="n">${hint}</span></label><div style="display:flex;gap:8px"><input type="text" inputmode="decimal" id="a-${k}" placeholder="0.00"${lim && Number.isFinite(lim.max) ? ` data-max="${lim.max}" data-maxmsg="${esc(lim.msg)}"` : ''}><button class="btn solid" data-do="${k}">${label.split(' ')[0]}</button></div></div>`;
// one check for typing and for clicking: '' when the amount is fine, otherwise the reason in plain words
function amountProblem(input) {
  if (!input) return 'Enter an amount.';
  if (!input.value.trim()) return '';
  const raw = normAmount(input.value);
  if (raw == null) return COMMA_MSG;
  if (!/^\d*\.?\d*$/.test(raw) || raw === '.') return 'Enter a number, for example 25 or 0.5.';
  const v = Number(raw);
  if (!(v > 0)) return 'Enter an amount above 0.';
  const max = input.dataset.max === undefined ? NaN : Number(input.dataset.max);
  if (Number.isFinite(max) && v > max * (1 + 1e-9) + 1e-9) return input.dataset.maxmsg || 'That is more than you can use right now.';
  return '';
}
function checkAmount(input) {
  const k = input.id.slice(2), btn = document.querySelector(`[data-do="${k}"]`), el = $('#err'), why = amountProblem(input);
  input.classList.toggle('bad', !!why); input.setAttribute('aria-invalid', why ? 'true' : 'false');
  if (btn) btn.disabled = !!why;
  if (el) el.textContent = why;
  return why;
}
const fmtTok = (n, sym) => `${(Math.floor((n || 0) * 1e4) / 1e4).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${sym}`;
const floor2 = n => Math.max(0, Math.floor((n || 0) * 100) / 100);
const usdc2 = n => `${floor2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;

/* ---------- oracle page ---------- */
function oracleView() {
  const cfg = UI.oracle;
  view.innerHTML = `<div class="wrap"><div class="split" style="align-items:end;margin-bottom:22px"><h1 style="font-size:clamp(34px,4vw,52px)">Oracle</h1>
    <p class="sub" style="margin:0">Configurable prices from one data source, side by side. Deviation from mid shows how much each method smooths — or lags — the book.</p></div>
    <div class="scroll"><table><thead><tr><th>Market</th><th class="num">Mid</th><th class="num">TWAP ${cfg.windowMin}m</th><th class="num">VWAP ${cfg.windowMin}m</th><th class="num">Depth-weighted ±${cfg.bandBps}</th><th class="num">Mark (HL)</th><th class="num">Oracle (HL)</th></tr></thead><tbody>
    ${ASSETS.map(({ coin }) => { const a = A(coin); if (!a.book) return ''; const mid = midOf(a.book), ctx = store.ctx.get(coin) || {};
      const cell = v => `<td class="num">${px(v)}<br><span class="faint">${v ? ((v - mid) / mid * 1e4).toFixed(1) + 'bps' : ''}</span></td>`;
      return `<tr class="go" data-go="m-${coin}"><td><b>${coin}</b></td><td class="num">${px(mid)}</td>${cell(twap(a.candles, cfg.windowMin))}${cell(vwap(a.candles, cfg.windowMin))}${cell(dwp(a.book, cfg.bandBps, mid))}${cell(ctx.mark)}${cell(ctx.oracle)}</tr>`; }).join('')}
    </tbody></table></div>
    <div class="panel" style="margin-top:22px"><header><h3>Compose · ${store.focus}</h3><div class="seg">${ASSETS.map(a => `<button data-focus="${a.coin}" aria-pressed="${a.coin === store.focus}">${a.coin}</button>`).join('')}</div></header><div class="body" id="orc">${A(store.focus).book ? oracleBlock(store.focus) : ''}</div></div>${historyBlock()}</div>`;
  loadHistory().then(() => { const h = $('#hist'); if (h && UI.route === 'oracle') { const tmp = document.createElement('div'); tmp.innerHTML = historyBlock(); h.replaceWith(tmp.querySelector('#hist')); } });
}

/* ---------- credit ---------- */
function creditView() {
  view.innerHTML = `<div class="wrap" style="padding-top:40px">
    <h1 style="font-size:clamp(34px,4.4vw,60px);max-width:20ch">What would it cost you to exit right now?</h1>
    <p class="sub" style="font-size:17px;max-width:62ch;margin-top:16px">Paste a Hyperliquid address. For every open position Isobath reads the live order book and shows what closing it now would cost, how much of the book it would take, and the largest size you can close at once. Read-only: nothing to sign.</p>
    <form id="cform" style="display:flex;flex-wrap:wrap;gap:10px;max-width:760px;margin-top:24px"><input type="text" id="caddr" style="flex:1;min-width:260px" placeholder="Hyperliquid address 0x…" value="${esc(UI.creditAddr || '')}" autocomplete="off" spellcheck="false"><button class="btn blue">Check my exits</button>${chain.account ? `<button type="button" class="btn" data-act="mine">Use my wallet</button>` : ''}</form>
    <div id="cout" style="margin-top:26px"></div></div>`;
  paintCredit();
}
const costCls = v => v == null ? '' : v === Infinity || v >= 100 ? 'liq' : v >= 25 ? 'warn' : 'ok';
const costTxt = v => v == null ? '—' : v === Infinity ? 'beyond book' : v < 1 ? '<0.01%' : (v / 100).toFixed(2) + '%';
function paintCredit() {
  const o = $('#cout'); if (!o) return;
  if (UI.creditBusy) { o.innerHTML = '<p class="faint">Reading the account and the order books behind its positions…</p>'; return; }
  if (UI.creditErr) { o.innerHTML = `<p class="liq">${esc(UI.creditErr)}</p>`; return; }
  const c = UI.credit;
  if (!c) { o.innerHTML = `<div class="three"><div><h3>Cost to close</h3><p>The average price impact of closing each position at market right now, in percent and in dollars, from the live book.</p></div><div><h3>Share of the book</h3><p>How much of the resting depth within 1% your position would eat. Above about a quarter, a market exit moves the price against you.</p></div><div><h3>Close at once up to</h3><p>The largest size you can close for 0.5% or less. Anything above it is cheaper to exit in parts.</p></div></div>`; return; }
  const rows = c.rows, total = rows.reduce((s, r) => s + (r.exitUsd || 0), 0), heavy = rows.filter(r => r.exitBps != null && (r.exitBps === Infinity || r.exitBps > 50)).length;
  const h = c.hype, hr = A('HYPE')?.risk, ltv = h && hr ? hr.at(h.value).ltv : null;
  o.innerHTML = `<div class="cards"><div><small>Account value</small><b>${usd(c.acct.accountValue)}</b></div><div><small>Open positions</small><b>${usd(rows.reduce((s, r) => s + r.notional, 0))}</b></div><div><small>Cost to close everything now</small><b class="${total > 0 ? 'warn' : ''}">${usd(total)}</b></div><div><small>Too big to close at once</small><b class="${heavy ? 'liq' : 'ok'}">${heavy} of ${rows.length}</b></div></div>
    ${rows.length ? `<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px"><button type="button" class="btn solid" data-act="share-x">Share on X</button><button type="button" class="btn" data-act="share-img">Download image</button><span class="faint" style="align-self:center;font-size:13px">The image shows totals only, never the address.</span></div>` : ''}
    ${rows.length ? `<div class="scroll" style="margin-top:20px"><table><thead><tr><th>Position</th><th class="num">Size</th><th class="num">Cost to close now</th><th class="num">Share of book within 1%</th><th class="num">Close at once up to</th><th class="num">To liquidation</th></tr></thead><tbody>
      ${rows.map(r => `<tr><td><b>${esc(r.coin)}</b> <span class="${r.size < 0 ? 'liq' : 'ok'}" style="font-size:12.5px">${r.size < 0 ? 'short' : 'long'}</span></td><td class="num">${usd(r.notional)}</td>
        <td class="num ${costCls(r.exitBps)}">${costTxt(r.exitBps)}${r.exitUsd ? ` <span class="faint">${usd(r.exitUsd)}</span>` : ''}</td>
        <td class="num ${r.share1 > 0.25 ? 'liq' : ''}">${r.share1 != null ? pct(r.share1) : '—'}</td>
        <td class="num">${r.safe50 != null ? usd(r.safe50) : '—'}</td>
        <td class="num ${r.distLiq != null && r.distLiq < 0.1 ? 'liq' : ''}">${r.distLiq != null ? pct(r.distLiq) : '—'}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="faint" style="margin-top:18px">No open perp positions on this account.</p>'}
    ${h ? `<div class="risk-box" style="margin-top:26px"><b>You hold ${h.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })} HYPE (${usd(h.value)}) on Hyperliquid spot.</b> Selling it now on the ${h.venue} book would cost ${costTxt(h.exitBps)}${h.exitUsd ? ` (${usd(h.exitUsd)})` : ''}. If you need dollars without selling, Isobath lends USDC against HYPE${ltv != null ? `: up to ${pct(ltv)} of its value for a position this size` : ''}. Launch caps currently limit the total collateral in the market (see the lending desk). <a href="#m-HYPE">Borrow against HYPE</a></div>` : ''}
    <details class="faq" style="margin-top:28px"><summary>Credit attestation (preview)</summary>
      <p>A read-only credit score from this account: base advance 50% of equity, scaled down by leverage above 3×, by exit liquidity and halved if a position is within 10% of liquidation. Elysium contracts cannot read HyperCore accounts yet, so this is an indication, not a loan.</p>
      <div class="cards"><div><small>Credit score</small><b>${c.score}/100</b></div><div><small>Indicative limit</small><b class="bidc">${usd(c.limit)}</b></div><div><small>Effective leverage</small><b>${c.effLev.toFixed(2)}×</b></div></div>
      <div class="panel" style="margin-top:14px"><div class="body">${c.steps.map(s => `<div class="line"><span>${esc(s.label)}</span><b>${usd(s.v)}</b></div>`).join('')}</div></div></details>
    <p class="note">Read at ${new Date(c.acct.time || Date.now()).toLocaleTimeString()} from Hyperliquid's public API. Costs are average price impact against the mid price, before fees. <a href="${HL.app}/explorer/address/${esc(c.user)}" target="_blank" rel="noopener">Open in Hyperliquid explorer</a>.</p>`;
}

/* ---------- Exit check: shareable card (totals only, no address) ---------- */
function exitTotals() {
  const c = UI.credit; if (!c) return null;
  const rows = c.rows, open = rows.reduce((s, r) => s + r.notional, 0), cost = rows.reduce((s, r) => s + (r.exitUsd || 0), 0);
  const heavy = rows.filter(r => r.exitBps != null && (r.exitBps === Infinity || r.exitBps > 50)).length;
  return { value: c.acct.accountValue, open, cost, heavy, n: rows.length, costPct: open > 0 ? cost / open : 0 };
}
function drawExitCard() {
  const t = exitTotals(); if (!t) return null;
  const W = 1200, H = 675, cv = document.createElement('canvas'); cv.width = W; cv.height = H; const g = cv.getContext('2d');
  const bg = g.createRadialGradient(W / 2, 250, 40, W / 2, 250, 760); bg.addColorStop(0, '#132a5c'); bg.addColorStop(1, '#060d1a');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(125,155,255,.14)'; g.lineWidth = 2;
  for (let r = 60; r < 700; r += 70) { g.beginPath(); g.arc(W / 2, 250, r, 0, Math.PI * 2); g.stroke(); }
  const F = 'Inter, system-ui, -apple-system, Segoe UI, Arial, sans-serif';
  g.textAlign = 'center'; g.fillStyle = '#8aa2ff'; g.font = `500 26px ${F}`; g.fillText('Isobath · Exit check on Hyperliquid', W / 2, 92);
  g.fillStyle = '#eef0ea'; g.font = `700 64px ${F}`; g.fillText('What would it cost me to exit now?', W / 2, 172);
  const money = v => '$' + (v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e4 ? Math.round(v / 1e3) + 'K' : v.toLocaleString('en-US', { maximumFractionDigits: 0 }));
  const cards = [['Open positions', money(t.open), '#eef0ea'], ['Cost to close everything now', money(t.cost) + (t.open ? ` · ${(t.costPct * 100).toFixed(2)}%` : ''), t.cost > 0 ? '#f0c060' : '#5fd3a0'], ['Too big to close at once', `${t.heavy} of ${t.n}`, t.heavy ? '#e8735a' : '#5fd3a0']];
  const cw = 340, gap = 30, x0 = (W - (cw * 3 + gap * 2)) / 2, y0 = 250;
  cards.forEach(([k, v, col], i) => {
    const x = x0 + i * (cw + gap);
    g.fillStyle = 'rgba(10,21,38,.88)'; g.strokeStyle = 'rgba(125,155,255,.35)'; g.lineWidth = 2;
    g.beginPath(); g.roundRect(x, y0, cw, 170, 18); g.fill(); g.stroke();
    g.textAlign = 'left'; g.fillStyle = '#9aa6bd'; g.font = `500 22px ${F}`; g.fillText(k, x + 26, y0 + 46);
    g.fillStyle = col; g.font = `700 ${v.length > 14 ? 38 : 46}px ${F}`; g.fillText(v, x + 26, y0 + 118);
  });
  g.textAlign = 'center'; g.fillStyle = '#c9d2e3'; g.font = `500 28px ${F}`; g.fillText('Collateral is worth what the book can absorb.', W / 2, 520);
  g.fillStyle = '#9aa6bd'; g.font = `400 21px ${F}`; g.fillText('Read live from Hyperliquid order books · average price impact before fees', W / 2, 560);
  g.fillStyle = '#8aa2ff'; g.font = `600 30px ${F}`; g.fillText('Check yours: useisobath.xyz/#credit', W / 2, 620);
  return cv;
}
function downloadExitCard() {
  const cv = drawExitCard(); if (!cv) return;
  const a = document.createElement('a'); a.href = cv.toDataURL('image/png'); a.download = 'isobath-exit-check.png'; document.body.appendChild(a); a.click(); a.remove();
}
document.addEventListener('click', e => {
  if (e.target.closest('[data-act="share-img"]')) downloadExitCard();
  if (e.target.closest('[data-act="share-x"]')) {
    const t = exitTotals(); if (!t) return;
    downloadExitCard();
    const m = v => '$' + Math.round(v).toLocaleString('en-US');
    const text = t.n ? `Checked what it would cost to exit my Hyperliquid positions right now: ${m(t.cost)} to close ${m(t.open)}${t.heavy ? `, and ${t.heavy} of ${t.n} ${t.heavy === 1 ? 'is' : 'are'} too big to close at once` : ''}.\n\nCollateral is worth what the book can absorb. Check yours 👇\nuseisobath.xyz/#credit @useisobath`
      : `Checked my Hyperliquid exits with @useisobath: no open positions to close. Collateral is worth what the book can absorb 👇\nuseisobath.xyz/#credit`;
    window.open('https://x.com/intent/post?text=' + encodeURIComponent(text), '_blank', 'noopener');
  }
});

/* ---------- portfolio (real Elysium balances) ---------- */
function portfolioView() {
  let inner;
  if (!chain.account) inner = `<p class="sub">Connect a wallet to see your balances on Elysium and any Isobath positions.</p><p style="margin-top:16px"><button class="btn solid" data-act="wallet">Connect wallet</button></p>`;
  else if (!chain.wallet) inner = `<p class="faint">${chain.err ? esc(chain.err) : 'Reading Elysium…'}</p>`;
  else {
    const hp = A('HYPE').risk?.mid;
    const rows = Object.entries(chain.positions).filter(([, p]) => p.coll || p.debt || p.supplied).map(([coin, p]) => { const r = A(coin).risk;
      return `<tr class="go" data-go="m-${coin}"><td><b>${coin}</b></td><td class="num">${p.coll.toLocaleString('en-US', { maximumFractionDigits: 4 })}</td><td class="num">${usd(r ? p.coll * r.mid : null)}</td><td class="num">${usd(p.debt)}</td><td class="num">${usd(p.supplied)}</td><td class="num ${p.health < 1.1 ? 'liq' : ''}">${isFinite(p.health) ? p.health.toFixed(2) : '—'}</td></tr>`; }).join('');
    inner = `<div class="cards">
      <div><small>HYPE (gas)</small><b>${chain.wallet.HYPE.toLocaleString('en-US', { maximumFractionDigits: 4 })}</b>${hp ? `<span class="faint n" style="font-size:12px">${usd(chain.wallet.HYPE * hp)}</span>` : ''}</div>
      <div><small>WHYPE</small><b>${chain.wallet.WHYPE.toLocaleString('en-US', { maximumFractionDigits: 4 })}</b></div>
      <div><small>USDC</small><b>${usd(chain.wallet.USDC)}</b></div>
      <div><small>Wallet</small><b class="n" style="font-size:18px">${short(chain.account)}</b><a class="faint" style="font-size:12px" href="${ELYSIUM.explorer}/address/${chain.account}" target="_blank" rel="noopener">explorer</a></div></div>
      <h3 style="margin:26px 0 8px">Isobath positions</h3>${!anyMarket() ? '<p class="faint">No Isobath market is deployed on Elysium yet, so there are no positions to show.</p>' : rows ? `<div class="scroll"><table><thead><tr><th>Market</th><th class="num">Collateral</th><th class="num">Value</th><th class="num">Debt</th><th class="num">Supplied</th><th class="num">Health</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="faint">No positions yet. Open a market to deposit collateral and borrow.</p>'}
      <p class="note">Read from Elysium's RPC ${chain.at ? ago(chain.at) + ' ago' : ''}.</p>`;
  }
  view.innerHTML = `<div class="wrap"><h1 style="font-size:clamp(34px,4vw,52px);margin-bottom:22px">Portfolio</h1>${inner}</div>`;
}

/* ---------- protocol ---------- */
function protocolView() {
  const T = [
    ['Depth-aware lending', 'LTV, liquidation threshold, borrow cap and max liquidation size computed from live bid depth', 'IsobathRiskEngine.sol · js/risk.js', 'live'],
    ['Depth-aware lending', 'Liquidations limited to one depth-sized chunk per call', 'IsobathMarket.liquidate()', 'contract'],
    ['… Elysium AMM liquidity', 'HYPE bid depth includes the deepest WHYPE/USDC v3 pool on Elysium', 'js/amm.js', 'live'],
    ['Configurable low-cost oracles', 'Mid, TWAP, VWAP and depth-weighted price with window and band parameters', 'js/oracle.js · IDepthSource', 'live'],
    ['… extremely cheap reads', LIVE_ORACLE ? `Live on Elysium at ${LIVE_ORACLE.source}: reports stored once by a keeper, read by view calls` : 'Reports stored once by a keeper, read by view calls; precompile adapter needs no push at all', 'KeeperDepthSource · PrecompileDepthSource', LIVE_ORACLE ? 'live' : 'contract'],
    ['Credit from Hyperliquid positions', 'Underwriting from clearinghouseState with exit-liquidity haircuts (indicative score, read-only)', 'js/credit.js', 'live'],
    ['Hyperliquid market data', 'Order book (two resolutions), candles, mark/oracle, funding, open interest', 'js/hl.js', 'live'],
  ];
  view.innerHTML = `<div class="wrap">
    <div class="kicker">Protocol</div><h1 style="font-size:clamp(34px,4vw,56px);max-width:18ch">A risk primitive the whole chain can read.</h1>
    <p class="sub" style="margin-top:16px;max-width:70ch">Lending on a fast chain fails when liquidations can't be filled. Isobath makes the fill capacity — not the price alone — the basis of every risk parameter, and publishes it as an on-chain report other protocols can consume.</p>
    <h2 style="margin:40px 0 16px">Architecture</h2>
    <div class="diagram">
      <div><b>Data sources</b>Hyperliquid info API (today) · Elysium HyperCore read precompile (ArbOS upgrade) · Elysium Uniswap v3 pools</div>
      <div><b>Depth reports</b><span class="n">IDepthSource</span>: KeeperDepthSource (EIP-712 signed, freshness-bounded) → PrecompileDepthSource (direct read)</div>
      <div><b>Risk engine</b><span class="n">IsobathRiskEngine</span>: LT, LTV, chunk, caps from report + governance-set bonus, horizon, κ, refill rate</div>
      <div><b>Markets</b><span class="n">IsobathMarket</span>: isolated collateral/USDC, caps enforced at deposit and borrow, chunked liquidations</div>
    </div>
    <h2 style="margin:40px 0 16px">Contracts</h2>${contractsTable()}
    <h2 style="margin:40px 0 16px">Traceability to Elysium's requests</h2>
    <div class="scroll"><table><thead><tr><th>Request</th><th>Isobath feature</th><th>Where</th><th>Status</th></tr></thead><tbody>${T.map(r => `<tr><td><b>${r[0]}</b></td><td>${r[1]}</td><td class="n" style="font-size:12.5px">${r[2]}</td><td><span class="tag ${r[3] === 'live' ? 'live' : r[3] === 'preview' ? 'sim' : 'next'}">${r[3]}</span></td></tr>`).join('')}</tbody></table></div>
    <h2 style="margin:40px 0 16px">What is real, what is not yet</h2>
    <div class="three">
      <div><h3>Real now</h3><p>All market data, depth maths, oracle values, risk parameters and credit reads come from Hyperliquid's live API and Elysium's RPC.</p></div>
      <div><h3>Not deployed yet</h3><p>${anyMarket() ? 'Lending markets are live for: ' + Object.keys(DEPLOYMENTS.markets).filter(k => DEPLOYMENTS.markets[k]?.market).join(', ') + '.' : 'The lending contracts are written but not yet deployed on Elysium. Until they are, the desk shows no balances and accepts no actions. Nothing on this site is simulated.'}</p></div>
      <div><h3>Waiting on Elysium</h3><p>On-chain depth reads (read precompile) and HyperCore execution (ElysiumCoreWriter + keeper lane), both scheduled for the ArbOS upgrade after mainnet. Neither is atomic with Elysium state.</p></div>
    </div>
    <p class="note" style="margin-top:20px">Chain: Elysium ${ELYSIUM.chainId} · RPC ${ELYSIUM.rpc} · <a href="${ELYSIUM.explorer}" target="_blank" rel="noopener">explorer</a></p></div>`;
}

/* ---------- wallet (connect only; contracts not deployed) ---------- */
document.addEventListener('click', e => { if (e.target.closest('[data-act="how"]')) document.getElementById('how')?.scrollIntoView({ behavior: 'smooth' }); });
document.addEventListener('click', async e => {
  if (!e.target.closest('[data-act="try"]')) return;
  if (!chain.account && !UI.wallet) await connectWallet();
  location.hash = '#borrow';
});
async function connectWallet() {
  if (REHEARSAL) { UI.wallet = REHEARSAL.user; $('#wbtn').textContent = short(REHEARSAL.user) + ' (test)'; await refreshChain(REHEARSAL.user); toast('Connected the rehearsal test account.'); render(); return; }
  const eth = window.ethereum;
  if (!eth) return toast(location.protocol === 'file:' ? 'No wallet found. Wallet extensions need "Allow access to file URLs" on file pages, or open the deployed site.' : 'No browser wallet found. Install Rabby or MetaMask.');
  try {
    const [a] = await eth.request({ method: 'eth_requestAccounts' }); UI.wallet = a;
    try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: ELYSIUM.hex }] }); }
    catch (e) { if (e.code !== 4902) { toast('Switch your wallet to the Elysium network to continue.'); return; } await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: ELYSIUM.hex, chainName: 'Elysium', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: [ELYSIUM.rpc], blockExplorerUrls: [ELYSIUM.explorer] }] }); }
    $('#wbtn').textContent = short(a); toast('Connected to Elysium.'); await refreshChain(a);
    render();
  } catch (e) { toast(e.message || 'Connection refused'); }
}
function toast(msg) { const t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); t.textContent = msg; document.body.append(t); setTimeout(() => t.remove(), 5000); }

/* ---------- events ---------- */
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-bwstep],[data-cmpsize],[data-ref],[data-go],[data-focus],[data-maxbps],[data-tab],[data-do],[data-act],[data-copy]'); if (!t) return;
  const d = t.dataset;
  if (d.cmpsize) { UI.cmp.size = +d.cmpsize; document.querySelectorAll('[data-cmpsize]').forEach(b => b.setAttribute('aria-pressed', b === t)); $('#cmp').innerHTML = compareBlock(); return; }
  if (d.bwstep) { UI.bwOpen = +d.bwstep; borrowUpdate(); return; }
  if (d.go) { location.hash = '#' + d.go; return; }
  if (d.ref) { UI.ref = +d.ref; document.querySelectorAll('[data-ref]').forEach(b => b.setAttribute('aria-pressed', +b.dataset.ref === UI.ref)); render(); return; }
  if (d.focus) { store.focus = d.focus; document.querySelectorAll('[data-focus]').forEach(b => b.setAttribute('aria-pressed', b === t)); poll(); render(); if (UI.route === 'oracle') oracleView(); return; }
  if (d.maxbps) { UI.maxBps = +d.maxbps; document.querySelectorAll('[data-maxbps]').forEach(b => b.setAttribute('aria-pressed', b === t)); marketUpdate(); return; }
  if (d.tab) { UI.tab = d.tab; desk(); return; }
  if (d.do) { const inp = d.do === 'repayAll' ? null : $('#a-' + d.do), el = $('#err'); if (d.do !== 'repayAll' && !inp) return; if (inp && !inp.value.trim()) { inp.classList.add('bad'); if (el) el.textContent = 'Enter an amount.'; return; } if (inp && checkAmount(inp)) return; const v = d.do === 'repayAll' ? 'all' : normAmount(inp.value); t.disabled = true;
    if (UI.busy) return;   // one wallet action at a time; redraws keep the buttons locked (bounty report, RoadtoRich)
    UI.busy = d.do; UI.busyMsg = 'Waiting for your wallet…'; UI.lastErr = ''; lockDesk();
    let msg = '';
    try { const h = await chainAct(d.do, store.focus, v, m => { UI.busyMsg = m; lockDesk(); }); toast(`Confirmed: ${short(h)}`); UI.bwOpen = null; }
    catch (err) { msg = explain(err); }
    finally { UI.busy = null; UI.busyMsg = ''; if (UI.route === 'borrow') borrowUpdate(); else if (UI.route === 'lend') lendUpdate(); else if (UI.route === 'market') marketUpdate(); UI.lastErr = msg; const e2 = $('#err'); if (e2) e2.textContent = msg; }
    return; }
  if (d.copy) { try { if (d.copy === 'isob') { await navigator.clipboard.writeText(ISOB.address); toast('$ISOB contract copied.'); return; } await navigator.clipboard.writeText($('#report').textContent); toast('Report copied.'); } catch { toast('Copy blocked here — select the text instead.'); } return; }
  if (d.act === 'resetcfg') { store.cfg = { ...RISK }; stressState.depth = 100; stressState.vol = 100; ASSETS.forEach(a => recompute(a.coin)); marketView(); }
  if (d.act === 'wallet') connectWallet();
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id?.startsWith('a-') && t.closest('.field')) { UI.lastErr = ''; checkAmount(t); return; }
  if (t.dataset.cmp) { UI.cmp.depth = +t.value; $('#cmp-depth-v').textContent = t.value + '%'; $('#cmp').innerHTML = compareBlock(); return; }
  if (t.dataset.stress) {
    const k = t.dataset.stress, v = +t.value; $('#v-' + k).textContent = v + t.dataset.unit;
    if (k === 'depth' || k === 'vol') stressState[k] = v;
    else { store.cfg[k] = k === 'kappa' ? v / 100 : v; ASSETS.forEach(a => recompute(a.coin)); }
    marketUpdate();
  }
  if (t.dataset.oracle) { UI.oracle[t.dataset.oracle] = t.dataset.oracle === 'method' ? t.value : +t.value; const o = $('#orc'); if (o) o.innerHTML = oracleBlock(store.focus); if (UI.route === 'oracle') oracleView(); }
});
async function runCredit(a) {
  UI.creditAddr = a;
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) { UI.creditErr = 'Enter a full 0x address.'; UI.credit = null; return paintCredit(); }
  UI.creditBusy = true; UI.creditErr = ''; paintCredit();
  try { UI.credit = await underwrite(a.toLowerCase()); } catch (err) { UI.creditErr = err.message || 'Could not read that account'; UI.credit = null; }
  UI.creditBusy = false; paintCredit();
}
document.addEventListener('submit', e => { if (e.target.id !== 'cform') return; e.preventDefault(); runCredit($('#caddr').value.trim()); });
document.addEventListener('click', e => { if (e.target.closest('[data-act="mine"]') && chain.account) { $('#caddr').value = chain.account; runCredit(chain.account); } });
$('#wbtn').addEventListener('click', connectWallet);
window.addEventListener('hashchange', route);
setInterval(() => { if (UI.route === 'stats') loadStats(() => { if (UI.route === 'stats') view.innerHTML = statsView(); }); }, 30000);
store.listeners.add(() => render(false));

document.querySelector('footer').innerHTML = footerHtml();
route();
poll(); setInterval(poll, 3000);
startKeeper(() => A('HYPE'), () => UI.oracle, () => { paintStatus(); if (UI.route === 'm-HYPE' || store.focus === 'HYPE') desk(); });
// Real wallet state: re-read Elysium every 15s while a wallet is connected.
setInterval(async () => { if (!chain.account) return; await refreshChain(chain.account); if (UI.route === 'portfolio') portfolioView(); else if (UI.route === 'borrow') borrowUpdate(); else if (UI.route === 'lend') lendUpdate(); else desk(); }, 15000);
window.ethereum?.on?.('accountsChanged', async ([a]) => { UI.wallet = a || null; $('#wbtn').textContent = a ? short(a) : 'Connect wallet'; await refreshChain(a || null); render(); });
