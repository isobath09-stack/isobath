// Isobath KNTQ keeper (9 Dec 2026). Same keeper as run-khype.mjs, for the KNTQ market: it measures HYPE exactly like run.mjs,
// then keeper/kntq.mjs turns that into a KNTQ report (HYPE x KNTQ/HYPE pool median, depth from the HYPE/KNTQ pool, safety brake).
// Uses its OWN key, KNTQ_KEEPER_KEY (a second keeper address allowed on the oracle), so the two keepers never share nonces.
// Original header: posts keeper-signed DepthReports to KeeperDepthSource on Elysium
// when HYPE moves more than DEVIATION from the on-chain report or the report is HEARTBEAT seconds old.
// Same maths as the website (js/*.js). The only secret is KEEPER_KEY: set it as an environment variable,
// never commit it. That key should only ever hold a little HYPE for gas.
import { book, candles, marketCtx } from '../js/hl.js';
import { mergeBooks, totalBidDepth } from '../js/depth.js';
import { computeRisk } from '../js/risk.js';
import { hypeAmmDepth } from '../js/amm.js';
import { report } from '../js/oracle.js';
import { RISK } from '../js/config.js';
import { sign, signTx1559, addressOf, keccak256 } from '../js/evm.js';
import { kntqAdapter, bandDepthAt } from './kntq.mjs';
import { HL } from '../js/config.js';

const env = process.env;
const RPC = env.RPC || 'https://rpc.elysium.kinetiq.xyz';
const SOURCE = env.ORACLE || '0x6fa690FAff6901CD047BACA961ccf81423a0895f';
const MARKET_ID = keccak256('KNTQ');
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
// Bounty report (Saroka, 9 Dec): a mistyped number (e.g. "15%") parses to NaN and silently disables a brake. Refuse to start.
for (const [n, v, lo, hi] of [['DEVIATION', DEVIATION, 0.0001, 0.2], ['HEARTBEAT', HEARTBEAT_S, 30, 300], ['EVERY_MS', EVERY_MS, 5000, 600000],
  ['MIN_DEPTH_USD', MIN_DEPTH_USD, 100, 1e9], ['MAX_SIGMA', MAX_SIGMA, 100, 100000], ['MAX_TAIL', MAX_TAIL, 10, 100000],
  ['DEPTH_WINDOW_MIN', DEPTH_WINDOW_MIN, 1, 240], ['CHUNK_BPS', CHUNK_BPS, 201, 499], ['MAX_ORACLE_DEV', MAX_ORACLE_DEV, 0.001, 0.2]])
  if (!Number.isFinite(v) || v < lo || v > hi) { console.error(`Config ${n}=${v} is not a number between ${lo} and ${hi}: not starting.`); process.exit(1); }

const HIST = [];   // { at, bands: bigint[6] }
// The oracle rejects any report more than 20% away from the last one (maxPriceJumpBps). After a bigger real move the
// keeper walks the on-chain price toward the real one in steps of at most MAX_STEP, instead of retrying a report that
// will always be rejected (bounty report: stale price for up to maxAge after a >20% move).
const MAX_STEP = 0.19, MAX_STEPS = 8;
// DRY=1: read-only rehearsal. Measures and prints the KNTQ report it WOULD post; no key, no signature, no transaction.
const DRY = env.DRY === '1';
const KEY = DRY ? '0x' + '1'.repeat(64) : (env.KNTQ_KEEPER_KEY || '').trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(KEY)) { console.error('Set KNTQ_KEEPER_KEY to the KNTQ keeper private key (0x + 64 hex characters).'); process.exit(1); }
const KEEPER = addressOf(KEY);
// Hardening of 3 Dec (bounty report, playerofficial19):
// 1. The keeper computes the EIP-712 digest itself and signs only that. The RPC's digest() answer is used as a cross-check:
//    on any mismatch nothing is signed, so a lying or intercepted RPC can no longer get a signature on a report it chose.
// 2. When the oracle is stale, latest() reverts but post() still compares with the stored price. The price walk now reads
//    the stored price directly from storage, so a move over 20% during an outage longer than maxAge is walked, not stuck.
// 3. The walk starts from the last price this keeper itself posted (it is the only keeper), not from what the RPC reports,
//    so a lying RPC cannot steer the walk. After a restart it falls back to the on-chain value.
const strip = h => h.slice(2);
const DOMAIN_SEPARATOR = keccak256('0x' + strip(keccak256('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'))
  + strip(keccak256('Isobath KeeperDepthSource')) + strip(keccak256('1')) + BigInt(CHAIN_ID).toString(16).padStart(64, '0') + BigInt(SOURCE).toString(16).padStart(64, '0'));
const REPORT_TYPEHASH = keccak256('DepthReport(bytes32 market,uint64 timestamp,uint64 hcTime,uint128 priceE8,uint32 sigma1mBpsE2,uint32 tailBpsPerHour,uint128[6] bidDepthUsdE6)');
// fields: [market, timestamp, hcTime, priceE8, sigma1mBpsE2, tailBpsPerHour, band0..band5], as in KeeperDepthSource.digest()
function localDigest(fields) {
  const h = v => BigInt(v).toString(16).padStart(64, '0');
  const bands = keccak256('0x' + fields.slice(6).map(h).join(''));                      // abi.encodePacked(uint128[6]): 32 bytes per element
  const struct = keccak256('0x' + strip(REPORT_TYPEHASH) + fields.slice(0, 6).map(h).join('') + strip(bands));
  return keccak256('0x1901' + strip(DOMAIN_SEPARATOR) + strip(struct));
}
let LAST = null;   // { price, ts } of the last report this keeper got confirmed on-chain
// A step whose receipt we did not see within 60 s (7 Dec bounty report): remember it and look it up before the next walk,
// so LAST follows what the oracle really stored instead of staying one step behind forever.
let PENDING = null;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const hex64 = v => BigInt(v).toString(16).padStart(64, '0');
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { rpcCode: j.error.code, rpcData: j.error.data });   // an answer from the node, not a transport failure
  return j.result;
}
async function onchain() {
  try {
    const r = await rpc('eth_call', [{ to: SOURCE, data: '0x79feb107' + hex64(MARKET_ID) }, 'latest']);
    return { ts: Number(BigInt('0x' + r.slice(2, 66))), price: Number(BigInt('0x' + r.slice(130, 194))) / 1e8 };
  } catch { return null; }   // NoReport or Stale
}

// The stored report without the staleness check: reports is mapping slot 2 (slot 0 packs governance, maxAge and
// maxPriceJumpBps; slot 1 is isKeeper). Its first slot packs timestamp (low 64 bits), hcTime (next 64) and priceE8 (high 128).
const REPORT_SLOT = keccak256('0x' + hex64(MARKET_ID) + hex64(2));
let rawOk = false;   // set by the startup self-test; the raw read is only trusted if it matched latest() once
async function onchainRaw() {
  try {
    const w = BigInt(await rpc('eth_getStorageAt', [SOURCE, REPORT_SLOT, 'latest']));
    const ts = Number(w & ((1n << 64n) - 1n)), price = Number(w >> 128n) / 1e8;
    return ts > 0 && price > 0 ? { ts, price } : null;
  } catch { return null; }
}
async function selfTest() {
  const f = [MARKET_ID, 1, 1000, 123456789, 1000, 150, 1, 2, 3, 4, 5, 6];
  const remote = await rpc('eth_call', [{ to: SOURCE, data: '0xa16626f3' + f.map(hex64).join('') }, 'latest']);
  if (remote.toLowerCase() !== localDigest(f)) throw new Error(`digest self-test FAILED (local ${localDigest(f)}, oracle ${remote}): not signing anything`);
  const on = await onchain(), raw = await onchainRaw();
  rawOk = !!(on && raw && on.ts === raw.ts && Math.abs(on.price - raw.price) < 1e-8);
  log(`self-test: digest OK · stored-price read ${rawOk ? 'OK' : on ? 'MISMATCH' : 'not checked (oracle stale now)'}`);
}

const S = { c1: [], c1At: 0, c5: [], c5At: 0, amm: null, ammAt: 0 };
async function measureHype() {
  const [fine, coarse] = await Promise.all([book('HYPE'), book('HYPE', 3)]);
  const b = mergeBooks(fine, coarse);
  if (!S.amm || Date.now() - S.ammAt > 60000) { const a = await hypeAmmDepth(); if (a) { S.amm = a; S.ammOkAt = Date.now(); } S.ammAt = Date.now(); }
  // Bounty report (Saroka, 9 Dec): a stale AMM snapshot expires after 10 minutes instead of counting forever.
  if (S.amm && Date.now() - (S.ammOkAt || 0) > 600000) S.amm = null;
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
  // exact ratio, rounded down (bounty report, Saroka, 9 Dec: Math.round loosened the cap for other CHUNK_BPS values)
  if (at >= bands[4]) { const cap = bands[4] + (at - bands[4]) * 300n / BigInt(CHUNK_BPS - 200); if (bands[5] > cap) bands[5] = cap; }
  rep.rawDepthUsdE6 = bands.map(String);   // before the rolling minimum: the kHYPE/KNTQ adapters apply their own (bounty report, 9 Dec)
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
  const fields = [MARKET_ID, ts, ts * 1000, rep.priceE8, rep.sigma1mBpsE2, rep.tailBpsPerHour, ...rep.bidDepthUsdE6];
  const body = fields.map(hex64).join('');
  const digest = localDigest(fields);
  const remote = await rpc('eth_call', [{ to: SOURCE, data: '0xa16626f3' + body }, 'latest']);
  if (String(remote).toLowerCase() !== digest) throw new Error('RPC digest differs from the locally computed one: nothing signed');
  const { v, r, s } = sign(digest, KEY);
  const data = '0xa1c9a8b7' + body + hex64(v) + hex64(r) + hex64(s);
  // Bounty report (Saroka, 7 Dec): a step the oracle refuses reverts already at gas estimation. Report it as "rejected"
  // so tick() resets the walk (LAST = null) instead of retrying the same refused step forever.
  // Only an execution revert means the oracle refused this report (7 Dec bounty report, Brainrot_GG): a timeout, a 429 or a
  // dropped connection says nothing about the price, so it must not reset the walk. It keeps LAST and the next tick retries.
  const gas = BigInt(await rpc('eth_estimateGas', [{ from: KEEPER, to: SOURCE, data }]).catch(e => {
    const m = e.message || String(e);
    if (e.rpcCode === 3 || /revert/i.test(m)) throw new Error('report rejected at gas estimate: ' + m);
    throw new Error('RPC problem at gas estimate (walk kept, retrying next tick): ' + m);
  })) * 13n / 10n;
  const [nonce, gasPrice] = await Promise.all([rpc('eth_getTransactionCount', [KEEPER, 'pending']), rpc('eth_gasPrice', [])]);
  const raw = signTx1559({ chainId: CHAIN_ID, nonce: BigInt(nonce), maxPriorityFeePerGas: 0n, maxFeePerGas: BigInt(gasPrice) * 2n, gas, to: SOURCE, value: 0n, data }, KEY);
  const hash = await rpc('eth_sendRawTransaction', [raw]);
  // Bounty report (Saroka, 9 Dec): track the transaction as PENDING right after broadcast, and keep polling through RPC
  // glitches. A 502 on the receipt must never make the keeper forget a report that is already on-chain (LAST desync).
  PENDING = { hash, price: Number(rep.priceE8) / 1e8, ts, at: Date.now() };
  for (let i = 0; i < 60; i++) {
    let rc = null;
    try { rc = await rpc('eth_getTransactionReceipt', [hash]); } catch { rc = null; }
    if (rc) { PENDING = null; if (rc.status !== '0x1') throw new Error('report rejected by the oracle: ' + hash); LAST = { price: Number(rep.priceE8) / 1e8, ts }; return hash; }
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error('transaction still pending: ' + hash);
}

const KQ = kntqAdapter(rpc, log);

// Bounty report (Brainrot_GG, 9 Dec): an external cross-check for the KNTQ/HYPE ratio. Hyperliquid spot KNTQ/USDC gives an
// implied ratio (KNTQ mid / HYPE price); the round is refused when the pool's median or live ratio is more than
// MAX_KNTQ_XDEV away from it, so a slow walk of the single Elysium pool can no longer become the posted price.
// Fail-closed: no Hyperliquid KNTQ book, a wide spread or a missing pair means no KNTQ report.
const MAX_KNTQ_XDEV = Number(env.MAX_KNTQ_XDEV || 0.05), MAX_KNTQ_SPREAD = Number(env.MAX_KNTQ_SPREAD || 0.02);
if (!(MAX_KNTQ_XDEV > 0.001 && MAX_KNTQ_XDEV <= 0.2) || !(MAX_KNTQ_SPREAD > 0.0005 && MAX_KNTQ_SPREAD <= 0.1)) { console.error('Config MAX_KNTQ_XDEV / MAX_KNTQ_SPREAD out of range: not starting.'); process.exit(1); }
async function hlInfo(body) {
  const r = await fetch(HL.info, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Hyperliquid API answered HTTP ${r.status}`);
  return r.json();
}
let KNTQ_SPOT = null;   // Hyperliquid spot pair name, e.g. "@334", found by token name, never typed by hand
async function kntqSpot() {
  if (KNTQ_SPOT) return KNTQ_SPOT;
  const m = await hlInfo({ type: 'spotMeta' });
  const tok = i => (m.tokens || []).find(t => t.index === i)?.name;
  const p = (m.universe || []).find(u => tok(u.tokens?.[0]) === 'KNTQ' && tok(u.tokens?.[1]) === 'USDC');
  if (!p) throw new Error('Hyperliquid spot KNTQ/USDC not found: KNTQ report not posted');
  KNTQ_SPOT = p.name; log(`cross-check venue: Hyperliquid spot KNTQ/USDC (${p.name})`);
  return KNTQ_SPOT;
}
async function crossCheck(k, hypeUsd) {
  const b = await book(await kntqSpot());
  const bid = b.bids[0]?.px, ask = b.asks[0]?.px;
  if (!(bid > 0 && ask > 0 && ask >= bid)) throw new Error('Hyperliquid KNTQ book empty: KNTQ report not posted');
  const mid = (bid + ask) / 2;
  if ((ask - bid) / mid > MAX_KNTQ_SPREAD) throw new Error(`Hyperliquid KNTQ spread ${((ask - bid) / mid * 100).toFixed(2)}% too wide: KNTQ report not posted`);
  const implied = mid / hypeUsd;
  const dev = Math.max(Math.abs(k.median / implied - 1), Math.abs(k.mid / implied - 1));
  if (dev > MAX_KNTQ_XDEV) throw new Error(`KNTQ pool ratio ${(dev * 100).toFixed(2)}% away from Hyperliquid spot (implied ${implied.toFixed(6)}): report not posted`);
  return { implied, dev };
}

async function measure() {
  const h = await measureHype();
  let x = null;
  const k = await KQ.report(h, bps => bandDepthAt(h.rawDepthUsdE6 || h.bidDepthUsdE6, bps), async m => { x = await crossCheck(m, Number(h.priceE8) / 1e8); });
  log(`KNTQ pool ${k.meta.mid.toFixed(5)} (median ${k.meta.median.toFixed(5)}, ${k.meta.samples} samples) · Hyperliquid ${x.implied.toFixed(5)} (${(x.dev * 100).toFixed(2)}% apart) · depth within 200 bps $${Math.round(Number(k.bidDepthUsdE6[4]) / 1e6)}`);
  if (Number(k.sigma1mBpsE2) > MAX_SIGMA || Number(k.tailBpsPerHour) > MAX_TAIL) throw new Error(`KNTQ sigma ${k.sigma1mBpsE2} / tail ${k.tailBpsPerHour} above the ceiling: report not posted`);
  delete k.meta; return k;
}

let busy = false;
async function tick() {
  if (busy) return; busy = true;
  // Bounty report (Saroka, 9 Dec): never run two ticks in parallel. A tick stuck for 3 minutes ends the process and
  // Railway restarts it clean (no shared state, no nonce race).
  const guard = setTimeout(() => { log('error: tick took longer than 3 minutes, restarting the keeper'); process.exit(1); }, 180000);
  try {
    if (PENDING) {
      const rc = await rpc('eth_getTransactionReceipt', [PENDING.hash]);
      if (!rc && Date.now() - PENDING.at < 600000) { log('waiting for pending report', PENDING.hash); return; }
      if (rc && rc.status === '0x1') { LAST = { price: PENDING.price, ts: PENDING.ts }; log('pending report confirmed', PENDING.hash); }
      else { LAST = null; log(rc ? 'pending report failed' : 'pending report not mined after 10 min', PENDING.hash, '· walk reset'); }
      PENDING = null;
    }
    const rep = await measure();
    const price = Number(rep.priceE8) / 1e8, on = await onchain();
    const moved = on ? Math.abs(price - on.price) / on.price : Infinity, age = on ? Date.now() / 1000 - on.ts : Infinity;
    if (moved < DEVIATION && age < HEARTBEAT_S) return;
    const gas = Number(BigInt(await rpc('eth_getBalance', [KEEPER, 'latest']))) / 1e18;
    // Walk toward the real price in steps the oracle accepts (each at most MAX_STEP from the previous report).
    // Never walk from a missing or zero on-chain price (it would step 0 * 1.19 = 0 forever): post the real price.
    // The walk starts only from this keeper's own last confirmed report (3 Dec, bounty report by Freeday): every price
    // it signs is then either the real price or a step from a price it signed itself, so nothing an RPC answers can
    // steer what gets signed. After a restart (no LAST) it posts the real price in one step; if the oracle refuses it
    // (a move over 20% while the keeper was down), governance runs the R-07 runbook.
    let ref = LAST, hash = '', steps = 0;
    for (;;) {
      let p = price;
      if (ref && Math.abs(p - ref.price) / ref.price > MAX_STEP) p = p > ref.price ? ref.price * (1 + MAX_STEP) : ref.price * (1 - MAX_STEP);
      const priceE8 = BigInt(Math.round(p * 1e8));
      hash = await post({ ...rep, priceE8 }, ref ? ref.ts : 0);
      steps++;
      if (p === price || steps >= MAX_STEPS) break;
      log(`stepped KNTQ to ${p.toFixed(5)} (real ${price.toFixed(5)}), step ${steps}`);
      ref = LAST || { price: p, ts: Math.floor(Date.now() / 1000) };
      await new Promise(res => setTimeout(res, 1500));
    }
    log(`posted KNTQ ${price.toFixed(5)} (moved ${isFinite(moved) ? (moved * 100).toFixed(2) + '%' : 'n/a'}, age ${isFinite(age) ? Math.round(age) + 's' : 'n/a'}${steps > 1 ? `, ${steps} steps` : ''}) tx ${hash} · keeper gas ${gas.toFixed(5)} HYPE${gas < 0.005 ? ' · LOW GAS: refill the keeper' : ''}`);
  } catch (e) {
    const m = e.message || String(e);
    // a refused step means our memory and the oracle disagree: forget it and post the real price next time
    if (/rejected/i.test(m) && LAST) { LAST = null; log('error:', m, '· walk reset'); }
    else log('error:', m, !LAST && /rejected/i.test(m) ? '· if the price moved more than 20% while the keeper was down, run the R-07 runbook' : '');
  }
  finally { clearTimeout(guard); busy = false; }
}

log(`Isobath KNTQ keeper ${KEEPER} → oracle ${SOURCE} on ${RPC} (deviation ${DEVIATION * 100}%, heartbeat ${HEARTBEAT_S}s, min depth $${MIN_DEPTH_USD} within 200 bps, max sigma ${MAX_SIGMA}, max tail ${MAX_TAIL}, depth window ${DEPTH_WINDOW_MIN} min, oracle check ${MAX_ORACLE_DEV * 100}%)`);
if (DRY) {
  log('DRY RUN: nothing is signed or sent. Measuring 3 rounds, 30 s apart…');
  (async () => {
    await KQ.check();
    for (let i = 0; i < 3; i++) {
      try {
        const r = await measure();
        log(`would post KNTQ $${(Number(r.priceE8) / 1e8).toFixed(5)} · sigma ${r.sigma1mBpsE2} · tail ${r.tailBpsPerHour} bps/h · depth bands $` + r.bidDepthUsdE6.map(b => Math.round(Number(b) / 1e6).toLocaleString('en-US')).join(' / $'));
      } catch (e) { log('would NOT post:', e.message || e); }
      if (i < 2) await new Promise(res => setTimeout(res, 30000));
    }
    log('DRY RUN done. Send a screenshot to Claude.'); process.exit(0);
  })().catch(e => { log('error:', e.message || e); process.exit(1); });
} else selfTest().then(() => KQ.check()).then(() => { tick(); setInterval(tick, EVERY_MS); }, e => { log('error:', e.message || e); process.exit(1); });
