// Custom canvas charts: the Sounding (depth descending from mid, isobath contours) and the impact curve.
import { curve, sellImpact, midOf } from './depth.js';
import { usd, bpsFmt, px } from './fmt.js';

let probe;
export function color(v) {
  if (!probe) { probe = document.createElement('i'); probe.style.cssText = 'position:absolute;visibility:hidden'; document.body.append(probe); }
  probe.style.color = `var(${v})`; return getComputedStyle(probe).color;
}
const rgba = (c, a) => c.replace(/^rgb\(([^)]+)\)$/, `rgba($1,${a})`);
function setup(canvas) {
  const dpr = Math.min(2, devicePixelRatio || 1), W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  return { ctx, W, H };
}
const MONO = () => getComputedStyle(document.documentElement).getPropertyValue('--mono');

export function sounding(canvas, { book, risk, maxBps = 200, cfg, hover }) {
  const { ctx, W, H } = setup(canvas);
  const C = { ink: color('--ink'), sub: color('--sub'), faint: color('--faint'), rule: color('--rule'), bid: color('--bid'), ask: color('--ask'), liq: color('--liq'), paper: color('--paper') };
  const mono = MONO();
  if (!book || !risk) { ctx.fillStyle = C.sub; ctx.font = `13px ${mono}`; ctx.textAlign = 'center'; ctx.fillText('Waiting for order book…', W / 2, H / 2); return; }
  const mid = midOf(book), narrow = W < 560;
  const top = 34, bot = H - 22, cx = W / 2, half = W / 2 - (narrow ? 10 : 18);
  const pts = curve(book, maxBps, 120, mid);
  const amm = book.ammFn;
  const maxUsd = Math.max(1, ...pts.map(p => p.bid + (amm ? amm(p.bps) : 0)), ...pts.map(p => p.ask)) * 1.08;
  const y = bps => top + (bot - top) * bps / maxBps;
  const xl = v => cx - half * v / maxUsd, xr = v => cx + half * v / maxUsd;

  // water column shading
  const g = ctx.createLinearGradient(0, top, 0, bot); g.addColorStop(0, rgba(C.bid, 0.02)); g.addColorStop(1, rgba(C.bid, 0.07));
  ctx.fillStyle = g; ctx.fillRect(0, top, W, bot - top);

  // bid area (book) + AMM layer
  const area = (xs, col, alpha) => {
    ctx.beginPath(); ctx.moveTo(cx, y(0));
    pts.forEach(p => ctx.lineTo(xs(p), y(p.bps)));
    ctx.lineTo(cx, y(maxBps)); ctx.closePath(); ctx.fillStyle = rgba(col, alpha); ctx.fill();
    ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, xs(p), y(p.bps))); ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.stroke();
  };
  if (amm) area(p => xl(p.bid + amm(p.bps)), C.bid, 0.08);
  area(p => xl(p.bid), C.bid, 0.2);
  area(p => xr(p.ask), C.ask, 0.16);

  // isobaths
  ctx.font = `${narrow ? 10.5 : 11.5}px ${mono}`; ctx.textBaseline = 'bottom';
  const bands = [10, 25, 50, 100, 200, 500, 1000].filter(b => b <= maxBps && (b / maxBps) > 0.04);
  for (const b of bands) {
    const yy = Math.round(y(b)) + 0.5, p = pts.reduce((a, q) => (Math.abs(q.bps - b) < Math.abs(a.bps - b) ? q : a));
    ctx.setLineDash([2, 4]); ctx.strokeStyle = rgba(C.ink, 0.28); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(W, yy); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = C.sub; ctx.textAlign = 'left'; ctx.fillText(`−${b}bps ${usd(p.bid + (amm ? amm(b) : 0))}`, 8, yy - 3);
    ctx.textAlign = 'right'; ctx.fillText(`${usd(p.ask)} +${b}bps`, W - 8, yy - 3);
  }

  // plumb line
  ctx.strokeStyle = C.ink; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(cx + 0.5, 12); ctx.lineTo(cx + 0.5, bot); ctx.stroke();
  ctx.fillStyle = C.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.font = `500 12px ${mono}`;
  ctx.fillText(`mid ${px(mid)}`, cx, 2 + 0);

  // liquidation band and chunk
  const bHalf = cfg.bonusBps / 2;
  if (bHalf <= maxBps) {
    const yy = Math.round(y(bHalf)) + 0.5;
    ctx.strokeStyle = C.liq; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(xl(risk.halfDepth.usd), yy); ctx.lineTo(cx, yy); ctx.stroke();
    // plumb bob
    ctx.fillStyle = C.liq; ctx.beginPath(); ctx.moveTo(cx, yy - 7); ctx.lineTo(cx + 5, yy); ctx.lineTo(cx, yy + 7); ctx.lineTo(cx - 5, yy); ctx.closePath(); ctx.fill();
    const xc = xl(risk.chunk);
    ctx.strokeStyle = C.liq; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(xc, yy - 10); ctx.lineTo(xc, yy + 10); ctx.stroke(); ctx.setLineDash([]);
    ctx.font = `500 ${narrow ? 10.5 : 12}px ${mono}`; ctx.textBaseline = 'top'; ctx.fillStyle = C.liq;
    const lab = narrow ? `chunk ${usd(risk.chunk)}` : `max liquidation chunk ${usd(risk.chunk)} · inside ${bHalf}bps`;
    const fits = cx + 10 + ctx.measureText(lab).width < W - 8;
    ctx.textAlign = fits ? 'left' : 'right'; ctx.fillText(lab, fits ? cx + 10 : cx - 10, yy + 6);
  }
  if (risk.partial) { ctx.fillStyle = C.faint; ctx.font = `11px ${mono}`; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText('book data ends before the deepest band — depth shown is a lower bound', cx, H - 4); }

  // hover readout
  if (hover && hover.y > top && hover.y < bot) {
    const bps = (hover.y - top) / (bot - top) * maxBps, p = pts.reduce((a, q) => (Math.abs(q.bps - bps) < Math.abs(a.bps - bps) ? q : a));
    const yy = Math.round(y(p.bps)) + 0.5;
    ctx.strokeStyle = C.ink; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(W, yy); ctx.stroke();
    const txt = `±${p.bps.toFixed(0)}bps   bids ${usd(p.bid + (amm ? amm(p.bps) : 0))}   asks ${usd(p.ask)}`;
    ctx.font = `500 12px ${mono}`; const w = ctx.measureText(txt).width + 16;
    ctx.fillStyle = C.ink; ctx.fillRect(Math.min(W - w - 4, Math.max(4, hover.x - w / 2)), yy - 26, w, 20);
    ctx.fillStyle = C.paper; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(txt, Math.min(W - w - 4, Math.max(4, hover.x - w / 2)) + 8, yy - 16);
  }
}

// Average price impact of a market sell vs size, log-x.
export function impactCurve(canvas, { book, risk, cfg }) {
  const { ctx, W, H } = setup(canvas);
  const C = { ink: color('--ink'), sub: color('--sub'), rule: color('--rule'), bid: color('--bid'), liq: color('--liq') };
  const mono = MONO();
  if (!book || !risk) return;
  const mid = midOf(book), padL = 46, padB = 26, padT = 14, padR = 40;
  const lo = Math.max(1e4, risk.chunk / 100), hi = Math.max(risk.chunk * 40, 1e8);
  const xs = Array.from({ length: 60 }, (_, i) => lo * (hi / lo) ** (i / 59));
  const ys = xs.map(s => sellImpact(book, s, mid)).map(r => (r.complete ? r.avgBps : null));
  const ymax = Math.max(cfg.bonusBps * 0.75, ...ys.filter(v => v != null)) * 1.1;
  const X = v => padL + (W - padL - padR) * Math.log(v / lo) / Math.log(hi / lo), Y = v => padT + (H - padT - padB) * (1 - v / ymax);
  ctx.font = `11px ${mono}`; ctx.fillStyle = C.sub; ctx.strokeStyle = C.rule;
  for (let i = 0; i <= 4; i++) { const v = ymax * i / 4, yy = Math.round(Y(v)) + 0.5; ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(bpsFmt(v), padL - 6, yy); }
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  for (let k = Math.ceil(Math.log10(lo)); k <= Math.floor(Math.log10(hi)); k++) { const v = 10 ** k; ctx.fillText(usd(v), X(v), H - 8); }
  // half-bonus line
  const hb = cfg.bonusBps / 2; ctx.setLineDash([4, 4]); ctx.strokeStyle = C.liq; ctx.beginPath(); ctx.moveTo(padL, Y(hb)); ctx.lineTo(W - padR, Y(hb)); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = C.liq; ctx.textAlign = 'left'; ctx.fillText(`½ bonus ${hb}bps`, padL + 6, Y(hb) - 5);
  ctx.beginPath(); let started = false;
  xs.forEach((v, i) => { if (ys[i] == null) return; const x = X(v), yy = Y(Math.min(ymax, ys[i])); started ? ctx.lineTo(x, yy) : ctx.moveTo(x, yy); started = true; });
  ctx.strokeStyle = C.bid; ctx.lineWidth = 2; ctx.stroke();
  // size-aware LTV on a right-hand 0–100% axis
  const Y2 = v => padT + (H - padT - padB) * (1 - Math.max(0, v - 0.4) / 0.6);   // 40%–100%
  ctx.beginPath(); let st = false;
  for (let i = 0; i <= 60; i++) { const v = lo * (hi / lo) ** (i / 60), l = risk.at(v).ltv; const x = X(v), yy = Y2(l); st ? ctx.lineTo(x, yy) : ctx.moveTo(x, yy); st = true; }
  ctx.strokeStyle = C.ink; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.fillStyle = C.ink; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  [0.4, 0.7, 1].forEach(v => ctx.fillText(`${Math.round(v * 100)}%`, W - 2, Y2(v)));
  const cxp = X(Math.min(hi, Math.max(lo, risk.chunk))), cy = Y(Math.min(ymax, risk.impactBps));
  ctx.fillStyle = C.liq; ctx.beginPath(); ctx.arc(cxp, cy, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.liq; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(`chunk ${usd(risk.chunk)} → ${bpsFmt(risk.impactBps)}`, Math.min(cxp + 8, W - 200), cy - 8);
}
