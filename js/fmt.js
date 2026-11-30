export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function usd(v, d = 1) {
  if (v == null || !isFinite(v)) return '—';
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(d)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(d)}M`;
  if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(a >= 1e5 ? 0 : d)}K`;
  return `${s}$${a.toFixed(a >= 100 ? 0 : 2)}`;
}
export function px(v) {
  if (v == null || !isFinite(v)) return '—';
  const d = v >= 1000 ? 1 : v >= 100 ? 2 : v >= 1 ? 3 : 5;
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
export const pct = (v, d = 1) => (v == null || !isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
export const bpsFmt = v => (v == null || !isFinite(v) ? '—' : `${v < 10 ? v.toFixed(1) : Math.round(v)}bps`);
export const short = a => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
export const ago = t => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
