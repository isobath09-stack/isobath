// Cinematic opener for the home page: the live order book drawn as a bathymetric chart.
// Each contour is an isobath: the dollar bid depth within ±N bps of mid, so a deeper book draws wider rings.
// The red ring is the largest single liquidation the book absorbs. A slow sonar ping marks each fresh read.
import { usd, px, pct } from './fmt.js';

const BAND_LABEL = { 10: '0.1%', 25: '0.25%', 50: '0.5%', 100: '1%', 200: '2%', 500: '5%' };
let raf = 0, t0 = 0, lastRisk = null, lastPing = 0;
const reduce = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function cineHtml(coin) {
  return `<section class="cine" aria-label="Isobath">
    <canvas id="rings" aria-hidden="true"></canvas>
    <div class="cine-vignette" aria-hidden="true"></div>
    <div class="cine-copy">
      <h1 class="cine-title"><span><span>Borrow USDC</span></span><span><span>against your HYPE.</span></span></h1>
      <p class="cine-lede">Keep your HYPE and get dollars. If the price falls, Isobath sells your collateral in small pieces the market can absorb, never all at once.</p>
      <div class="cine-cta"><button class="btn blue" data-act="try">${'Connect wallet and try'}</button><button class="btn ghost" data-act="how">How it works</button></div>
      <p class="cine-note">The rings behind this text are the live ${coin} order book on Hyperliquid.</p>
    </div>
    <dl class="cine-read" id="cineRead" aria-live="off"></dl>
  </section>`;
}

export function cineUpdate(coin, r) {
  lastRisk = r;
  const el = document.getElementById('cineRead'); if (!el) return;
  if (!r) { el.innerHTML = [['Max loan-to-value', '80%'], ['Liquidations', 'In small pieces'], ['Contracts', 'Source-verified'], ['Loan limits', 'Set by depth']].map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join(''); return; }
  const b50 = r.bands.find(b => b.bps === 50);
  el.innerHTML = [
    [`${coin} mid`, px(r.mid)],
    ['Bids within 0.5%', b50 ? usd(b50.usd) : '—'],
    ['Largest single liquidation', usd(r.chunk)],
    ['LTV on a $1M loan', pct(r.at(1e6).ltv)],
  ].map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
}

export function startCine() {
  const c = document.getElementById('rings'); if (!c) return;
  cancelAnimationFrame(raf); t0 = performance.now(); lastPing = -99;
  const still = reduce();
  const frame = now => {
    if (!document.body.contains(c)) return;
    draw(c, still ? 99 : (now - t0) / 1000);
    if (!still) raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
}

function draw(c, t) {
  const dpr = Math.min(2, devicePixelRatio || 1), W = c.clientWidth, H = c.clientHeight;
  if (c.width !== W * dpr || c.height !== H * dpr) { c.width = W * dpr; c.height = H * dpr; }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const narrow = W < 760;
  const cx = narrow ? W * 0.5 : W * 0.7, cy = narrow ? H * 0.3 : H * 0.44;
  const R = Math.min(narrow ? W * 0.6 : W * 0.34, H * (narrow ? 0.32 : 0.44));
  const r = lastRisk, bands = r?.bands?.length ? r.bands : [10, 25, 50, 100, 200, 500].map((bps, i) => ({ bps, usd: (i + 1) ** 2 }));
  const max = Math.max(...bands.map(b => b.usd || 0), 1);
  const rad = usdv => 0.14 * R + 0.86 * R * Math.sqrt(Math.max(0, usdv) / max);
  const ease = p => 1 - Math.pow(1 - Math.max(0, Math.min(1, p)), 3);

  // faint background soundings: a dotted grid, like depth marks on a chart
  g.fillStyle = 'rgba(159,183,255,0.07)';
  for (let x = 24; x < W; x += 34) for (let y = 24; y < H; y += 34) g.fillRect(x, y, 1.2, 1.2);

  const blob = (rr, seed, drift) => {
    const pts = [];
    for (let i = 0; i <= 120; i++) {
      const a = (i / 120) * Math.PI * 2;
      const k = 1 + 0.07 * Math.sin(3 * a + seed + drift) + 0.045 * Math.sin(5 * a - seed * 1.7 + drift * 0.6) + 0.03 * Math.sin(2 * a + seed * 2.3);
      pts.push([cx + Math.cos(a) * rr * k * 1.08, cy + Math.sin(a) * rr * k * 0.92]);
    }
    return pts;
  };
  const stroke = (pts, prog) => {
    const n = Math.max(2, Math.floor(pts.length * prog));
    g.beginPath(); g.moveTo(...pts[0]); for (let i = 1; i < n; i++) g.lineTo(...pts[i]); g.stroke();
  };

  // contours, drawn in from the centre outward on load, then breathing slowly
  bands.forEach((b, i) => {
    const p = ease((t - 0.25 - i * 0.16) / 1.1); if (p <= 0) return;
    const rr = rad(b.usd), pts = blob(rr, 0.4 + i * 0.12, t * 0.12);
    g.strokeStyle = `rgba(159,183,255,${0.16 + 0.5 * (1 - i / bands.length)})`; g.lineWidth = i === 0 ? 1.6 : 1.1;
    stroke(pts, p);
    const gap = i ? rr - rad(bands[i - 1].usd) : 99;
    if (p > 0.98 && !narrow && gap > 22) {
      const lp = pts[Math.floor(pts.length * (0.83 - i * 0.025))], la = ease((t - 1.6 - i * 0.12) / 0.6);
      g.globalAlpha = la; g.fillStyle = 'rgba(232,235,228,0.72)'; g.font = '500 11.5px "IBM Plex Mono", monospace';
      g.fillText(`±${BAND_LABEL[b.bps] || b.bps + 'bp'}  ${usd(b.usd)}`, lp[0] + 8, lp[1] - 6); g.globalAlpha = 1;
    }
  });

  // the largest single liquidation, as a red ring
  if (r?.chunk) {
    const p = ease((t - 1.5) / 1); if (p > 0) {
      const pts = blob(rad(r.chunk), 0.4 + 0.3, t * 0.12);
      g.setLineDash([5, 6]); g.strokeStyle = 'rgba(255,107,85,0.85)'; g.lineWidth = 1.4; stroke(pts, p); g.setLineDash([]);
      if (p > 0.98 && !narrow) {
        const lp = pts[Math.floor(pts.length * 0.36)];
        g.fillStyle = 'rgba(255,107,85,0.95)'; g.font = '500 11.5px "IBM Plex Mono", monospace';
        g.fillText(`max liquidation  ${usd(r.chunk)}`, lp[0] + 10, lp[1] + 18);
      }
    }
  }

  // sonar ping every 6 s: the keeper reading the book again
  if (t > 2.2) {
    const cyc = (t - 2.2) % 6, p = cyc / 2.4;
    if (p < 1) { g.strokeStyle = `rgba(125,155,255,${0.5 * (1 - p)})`; g.lineWidth = 1.2; g.beginPath(); g.ellipse(cx, cy, R * 1.15 * p * 1.08, R * 1.15 * p * 0.92, 0, 0, Math.PI * 2); g.stroke(); }
  }
  // plumb mark at mid
  const d = ease((t - 0.05) / 0.4);
  g.fillStyle = '#7d9bff'; g.beginPath(); g.arc(cx, cy, 4.5 * d, 0, Math.PI * 2); g.fill();
  g.strokeStyle = `rgba(125,155,255,${0.35 * d})`; g.beginPath(); g.arc(cx, cy, 11 * d, 0, Math.PI * 2); g.stroke();
}
