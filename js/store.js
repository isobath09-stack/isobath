// Data orchestration: polls Hyperliquid (and Elysium for HYPE), recomputes risk, notifies views.
import { ASSETS, RISK } from './config.js';
import { marketCtx, book, candles, hlStatus } from './hl.js';
import { mergeBooks } from './depth.js';
import { computeRisk } from './risk.js';
import { hypeAmmDepth, ammStatus } from './amm.js';

const store = { mode: 'connecting', ctx: new Map(), assets: new Map(), cfg: { ...RISK }, listeners: new Set(), focus: 'BTC' };
const emit = () => store.listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } });
for (const a of ASSETS) store.assets.set(a.coin, { ...a, book: null, candles: [], c5: [], c5At: 0, risk: null, updated: 0, candlesAt: 0, err: '' });

let ammFn = null, ammAt = 0;
function recompute(coin) {
  const a = store.assets.get(coin);
  if (a?.book) a.risk = computeRisk(a.book, a.candles, store.cfg, undefined, undefined, a.c5);
}

async function loadAsset(coin, withCandles) {
  const a = store.assets.get(coin);
  try {
    const [fine, coarse] = await Promise.all([book(coin), book(coin, 3)]);
    const b = mergeBooks(fine, coarse);
    if (a.elysium) {
      if (!ammFn || Date.now() - ammAt > 60000) { ammFn = (await hypeAmmDepth()) || ammFn; ammAt = Date.now(); }
      b.ammFn = ammFn;
    }
    a.book = b;
    if (withCandles || !a.candles.length) { a.candles = await candles(coin, '1m', 1440); a.candlesAt = Date.now(); }
    if (!a.c5.length || Date.now() - a.c5At > 300000) { a.c5 = await candles(coin, '5m', 10080); a.c5At = Date.now(); }
    a.updated = Date.now(); a.err = '';
    recompute(coin);
  } catch (e) { a.err = e.message; }
}

let tick = 0;
async function poll() {
  tick++;
  try {
    if (tick % 3 === 1 || !store.ctx.size) store.ctx = await marketCtx();
    const focus = store.focus;
    // focused market every tick (3s), the rest every 4th tick; candles once a minute
    const coins = ASSETS.map(a => a.coin).filter(c => c === focus || tick % 4 === 1);
    await Promise.all(coins.map(c => loadAsset(c, Date.now() - (store.assets.get(c).candlesAt || 0) > 60000)));
    store.mode = coins.every(c => store.assets.get(c).err) ? 'offline' : 'live';   // loadAsset keeps its errors
  } catch {
    if (store.mode === 'connecting' || store.mode === 'live') store.mode = hlStatus.ok === false ? 'offline' : store.mode;
  }
  emit();
}

export { store, recompute, poll, hlStatus, ammStatus };
