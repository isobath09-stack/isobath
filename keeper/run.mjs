// Isobath keeper for a server (Node 20+). Posts keeper-signed HYPE DepthReports to KeeperDepthSource on Elysium
// when HYPE moves more than DEVIATION from the on-chain report or the report is HEARTBEAT seconds old.
// Same maths as the website (js/*.js). The only secret is KEEPER_KEY: set it as an environment variable,
// never commit it. That key should only ever hold a little HYPE for gas.
import { book, candles, marketCtx } from '../js/hl.js';
import { mergeBooks, totalBidDepth } from '../js/depth.js';
import { computeRisk } from '../js/risk.js';
import { hypeAmmDepth } from '../js/amm.js';
import { report } from '../js/oracle.js';
import { RISK } from '../js/config.js';
import { sign, signTx1559, addressOf } from '../js/evm.js';

const env = process.env;
const RPC = env.RPC || 'https://rpc.elysium.kinetiq.xyz';
const SOURCE = env.ORACLE || '0x6fa690FAff6901CD047BACA961ccf81423a0895f';
const MARKET_ID = '0xa8631acbe37917ccaaf28385e6997f2db9e3876151964f689ee4762ac40f71b8'; // keccak256("HYPE")
const CHAIN_ID = 99901n;
// Heartbeat 300 s (was 3000): a fresh report at least every 5 minutes even when the price is flat, so the oracle's
// maxAge can be lowered to 15 minutes (bounty reports of 3 Dec: a 65-minute stale window is too long).
const DEVIATION = Number(env.DEVIATION || 0.005), HEARTBEAT_S = Math.min(Number(env.HEARTBEAT || 300), 300), EVERY_MS = Number(env.EVERY_MS || 30000);
// Minimum believable depth: HYPE has millions of dollars of bids within 2%. A report with less than MIN_DEPTH_USD
// within 200 bps is a feed fault, not a market: skip it instead of letting a dust book shrink the chunk and push LT to 0
// (bounty reports of 3 Dec: thin, dust or near-zero depth reports).
const MIN_DEPTH_USD = Number(env.MIN_DEPTH_USD || 10000);
// Sane ceilings for the volatility inputs: live values are about 1,000-1,200 (sigma, bps x 100 per minute) and
// 150-600 bps/h (tail). 20,000 and 10,000 are far above any real market and well below what would freeze borrowing.
const MAX_SIGMA = Number(env.MAX_SIGMA || 20000), MAX_TAIL = Number(env.MAX_TAIL || 10000);
const ORACLE_CFG = { method: 'dwp', windowMin: 30, bandBps: 50 };
// Hardening of 3 Dec (bounty reports, planned before any cap increase):
// 1. Rolling minimum: each posted band is the smallest value seen over the last DEPTH_WINDOW_MIN minutes, so spoof
//    bids or briefly inflated AMM liquidity must stay exposed on the book for the whole window to count (@Brainrot_GG).
// 2. Band clamp: the risk engine interpolates linearly between 200 and 500 bps and measures the chunk at CHUNK_BPS
//    (bonus / 2 = 250). The 500 bps band is capped so that interpolation can never exceed the real depth at 250
//    (@hotboydue444).
// 3. Oracle cross-check: no report when the book price is more than MAX_ORACLE_DEV away from Hyperliquid's own
//    oracle price (a median of external venues), so a walked book mid is never signed (BoyD).
const DEPTH_WINDOW_MIN = Number(env.DEPTH_WINDOW_MIN || 30), CHUNK_BPS = Number(env.CHUNK_BPS || 250);
const MAX_ORACLE_DEV = Number(env.MAX_ORACLE_DEV || 0.02);
const HIST = [];   // { at, bands: bigint[6] }
// The oracle rejects any report more than 20% away from the last one (maxPriceJumpBps). After a bigger real move the
// keeper walks the on-chain price toward the real one in steps of at most MAX_STEP, instead of retrying a report that
// will always be rejected (bounty report: stale price for up to maxAge after a >20% move).
const MAX_STEP = 0.19, MAX_STEPS = 8;
const KEY = (env.KEEPER_KEY || '').trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(KEY)) { console.error('Set KEEPER_KEY to the keeper private key (0x + 64 hex characters).'); process.exit(1); }
const KEEPER = addressOf(KEY);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const hex64 = v => BigInt(v).toString(16).padStart(64, '0');
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
async function onchain() {
  try {
    const r = await rpc('eth_call', [{ to: SOURCE, data: '0x79feb107' + hex64(MARKET_ID) }, 'latest']);
    return { ts: Number(BigInt('0x' + r.slice(2, 66))), price: Number(BigInt('0x' + r.slice(130, 194))) / 1e8 };
  } catch { return null; }   // NoReport or Stale
}

const S = { c1: [], c1At: 0, c5: [], c5At: 0, amm: null, ammAt: 0 };
async function measure() {
  const [fine, coarse] = await Promise.all([book('HYPE'), book('HYPE', 3)]);
  const b = mergeBooks(fine, coarse);
  if (!S.amm || Date.now() - S.ammAt > 60000) { S.amm = (await hypeAmmDepth()) || S.amm; S.ammAt = Date.now(); }
  b.ammFn = S.amm;
  if (Date.now() - S.c1At > 60000) { S.c1 = await candles('HYPE', '1m', 1440); S.c1At = Date.now(); }
  if (Date.now() - S.c5At > 300000) { S.c5 = await candles('HYPE', '5m', 10080); S.c5At = Date.now(); }
  const risk = computeRisk(b, S.c1, { ...RISK }, undefined, undefined, S.c5);
  const rep = report('HYPE', { book: b, candles: S.c1, c5: S.c5 }, risk, ORACLE_CFG);
  if (rep.bidDepthUsdE6.length !== 6) throw new Error('depth bands not ready');
  // F-01 (bounty): never publish an empty or broken book. If Hyperliquid returns no bids, skip this round;
  // the last good report stays on-chain, and if the outage lasts the oracle goes stale (borrows and liquidations pause).
  let bands = rep.bidDepthUsdE6.map(BigInt);
  if (bands.some(b => b <= 0n)) throw new Error('empty depth band: report not posted');
  if (bands.some((b, i) => i > 0 && b < bands[i - 1])) throw new Error('depth bands not cumulative: report not posted');
  if (bands[4] < BigInt(Math.round(MIN_DEPTH_USD * 1e6))) throw new Error(`depth within 200 bps below $${MIN_DEPTH_USD}: report not posted`);
  // 2. Band clamp at the chunk point: d200 + (d500 - d200) * (CHUNK_BPS - 200) / 300 must not exceed the real depth there.
  const at = BigInt(Math.round(totalBidDepth(b, CHUNK_BPS).usd * 1e6));
  const k = BigInt(Math.round(300 / (CHUNK_BPS - 200)));
  if (at >= bands[4]) { const cap = bands[4] + (at - bands[4]) * k; if (bands[5] > cap) bands[5] = cap; }
  // 1. Rolling minimum over the window (band by band; the minimum of cumulative curves is still cumulative).
  const now = Date.now(); HIST.push({ at: now, bands });
  while (HIST.length && now - HIST[0].at > DEPTH_WINDOW_MIN * 60000) HIST.shift();
  bands = bands.map((_, i) => HIST.reduce((m, h) => (h.bands[i] < m ? h.bands[i] : m), bands[i]));
  rep.bidDepthUsdE6 = bands.map(String);
  // 3. Cross-check against Hyperliquid's oracle price.
  const ctx = (await marketCtx()).get('HYPE'); const ref = ctx && ctx.oracle;
  if (!ref || !(ref > 0)) throw new Error('Hyperliquid oracle price unavailable: report not posted');
  const dev = Math.abs(Number(rep.priceE8) / 1e8 - ref) / ref;
  if (dev > MAX_ORACLE_DEV) throw new Error(`book price ${(dev * 100).toFixed(2)}% away from Hyperliquid oracle: report not posted`);
  // Bounty reports of 3 Dec: never sign a report with a missing or zero price, or with an absurd volatility input.
  // A one-sided book or empty candles can make the price null (-> 0); a unit error can inflate sigma or tail and
  // freeze borrowing (LTV 0). Skip the round instead; the last good report stays on-chain.
  const pE8 = BigInt(rep.priceE8 || 0);
  if (pE8 <= 0n) throw new Error('missing or zero price: report not posted');
  if (Number(rep.sigma1mBpsE2) > MAX_SIGMA) throw new Error(`sigma ${rep.sigma1mBpsE2} above ${MAX_SIGMA}: report not posted`);
  if (Number(rep.tailBpsPerHour) > MAX_TAIL) throw new Error(`tail ${rep.tailBpsPerHour} bps/h above ${MAX_TAIL}: report not posted`);
  return rep;
}

async function post(rep, prevTs = 0) {
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const ts = Math.max(parseInt(block.timestamp, 16) + 1, Math.floor(Date.now() / 1000) - 2, prevTs + 1);
  const body = [MARKET_ID, ts, ts * 1000, rep.priceE8, rep.sigma1mBpsE2, rep.tailBpsPerHour, ...rep.bidDepthUsdE6].map(hex64).join('');
  const digest = await rpc('eth_call', [{ to: SOURCE, data: '0xa16626f3' + body }, 'latest']);
  const { v, r, s } = sign(digest, KEY);
  const data = '0xa1c9a8b7' + body + hex64(v) + hex64(r) + hex64(s);
  const gas = BigInt(await rpc('eth_estimateGas', [{ from: KEEPER, to: SOURCE, data }])) * 13n / 10n;
  const [nonce, gasPrice] = await Promise.all([rpc('eth_getTransactionCount', [KEEPER, 'pending']), rpc('eth_gasPrice', [])]);
  const raw = signTx1559({ chainId: CHAIN_ID, nonce: BigInt(nonce), maxPriorityFeePerGas: 0n, maxFeePerGas: BigInt(gasPrice) * 2n, gas, to: SOURCE, value: 0n, data }, KEY);
  const hash = await rpc('eth_sendRawTransaction', [raw]);
  for (let i = 0; i < 60; i++) {
    const rc = await rpc('eth_getTransactionReceipt', [hash]);
    if (rc) { if (rc.status !== '0x1') throw new Error('report rejected by the oracle: ' + hash); return hash; }
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error('transaction still pending: ' + hash);
}

let busy = false;
async function tick() {
  if (busy) return; busy = true;
  const guard = setTimeout(() => { log('error: tick took longer than 3 minutes, resetting'); busy = false; }, 180000);
  try {
    const rep = await measure();
    const price = Number(rep.priceE8) / 1e8, on = await onchain();
    const moved = on ? Math.abs(price - on.price) / on.price : Infinity, age = on ? Date.now() / 1000 - on.ts : Infinity;
    if (moved < DEVIATION && age < HEARTBEAT_S) return;
    const gas = Number(BigInt(await rpc('eth_getBalance', [KEEPER, 'latest']))) / 1e18;
    // Walk toward the real price in steps the oracle accepts (each at most MAX_STEP from the previous report).
    // Never walk from a missing or zero on-chain price (it would step 0 * 1.19 = 0 forever): post the real price.
    let ref = on && on.price > 0 ? on : null, hash = '', steps = 0;
    for (;;) {
      let p = price;
      if (ref && Math.abs(p - ref.price) / ref.price > MAX_STEP) p = p > ref.price ? ref.price * (1 + MAX_STEP) : ref.price * (1 - MAX_STEP);
      const priceE8 = BigInt(Math.round(p * 1e8));
      hash = await post({ ...rep, priceE8 }, ref ? ref.ts : 0);
      steps++;
      if (p === price || steps >= MAX_STEPS) break;
      log(`stepped HYPE to ${p.toFixed(3)} (real ${price.toFixed(3)}), step ${steps}`);
      const now = await onchain(); ref = now || { price: p, ts: Math.floor(Date.now() / 1000) };
      await new Promise(res => setTimeout(res, 1500));
    }
    log(`posted HYPE ${price.toFixed(3)} (moved ${isFinite(moved) ? (moved * 100).toFixed(2) + '%' : 'n/a'}, age ${isFinite(age) ? Math.round(age) + 's' : 'n/a'}${steps > 1 ? `, ${steps} steps` : ''}) tx ${hash} · keeper gas ${gas.toFixed(5)} HYPE${gas < 0.005 ? ' · LOW GAS: refill the keeper' : ''}`);
  } catch (e) { log('error:', e.message || e); }
  finally { clearTimeout(guard); busy = false; }
}

log(`Isobath keeper ${KEEPER} → oracle ${SOURCE} on ${RPC} (deviation ${DEVIATION * 100}%, heartbeat ${HEARTBEAT_S}s, min depth $${MIN_DEPTH_USD} within 200 bps, max sigma ${MAX_SIGMA}, max tail ${MAX_TAIL}, depth window ${DEPTH_WINDOW_MIN} min, oracle check ${MAX_ORACLE_DEV * 100}%)`);
tick(); setInterval(tick, EVERY_MS);
