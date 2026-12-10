// Isobath KNTQ keeper (9 Dec 2026). Same keeper as run-khype.mjs, for the KNTQ market: it measures HYPE exactly like run.mjs,
// then keeper/kntq.mjs turns that into a KNTQ report (HYPE x KNTQ/HYPE pool median, depth from the HYPE/KNTQ pool, safety brake).
// Uses its OWN key, KNTQ_KEEPER_KEY (a second keeper address allowed on the oracle), so the two keepers never share nonces.
// Original header: posts keeper-signed DepthReports to KeeperDepthSource on Elysium
// when HYPE moves more than DEVIATION from the on-chain report or the report is HEARTBEAT seconds old.
// Same maths as the website (js/*.js). The only secret is KEEPER_KEY: set it as an environment variable,
// never commit it. That key should only ever hold a little HYPE for gas.
import { book, candles, marketCtx, hlStatus } from '../js/hl.js';
import { mergeBooks, totalBidDepth } from '../js/depth.js';
import { computeRisk } from '../js/risk.js';
import { hypeAmmDepth } from '../js/amm.js';
import { report } from '../js/oracle.js';
import { RISK } from '../js/config.js';
import { sign, addressOf, keccak256 } from '../js/evm.js';
import { makeSender, oracleRejected } from './sender.mjs';
import { kntqAdapter, bandDepthAt, RATIO_WINDOW_MIN } from './kntq.mjs';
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
// Pending transactions are tracked by keeper/sender.mjs (TX below), which also re-sends a stuck nonce.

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
  // Candles are the heaviest Hyperliquid calls. A failed refresh (429) is not retried every tick: the last good candles
  // stay in use for up to 10 minutes (1m) or 2 hours (5m), so a busy shared IP is not kept over its limit by this keeper.
  // Bounty report (9 Dec night): staleness is checked on EVERY tick, outside the refresh, and a failed refresh of an empty
  // or stale series is retried next tick instead of waiting out the full cooldown.
  const now0 = Date.now();
  if (now0 - S.c1At > 60000) { S.c1At = now0; try { S.c1 = await candles('HYPE', '1m', 1440); S.c1OkAt = Date.now(); } catch (e) { if (!S.c1.length || now0 - (S.c1OkAt || 0) > 600000) S.c1At = 0; throw e; } }
  if (now0 - S.c5At > 1800000) { S.c5At = now0; try { S.c5 = await candles('HYPE', '5m', 10080); S.c5OkAt = Date.now(); } catch (e) { if (!S.c5.length || now0 - (S.c5OkAt || 0) > 7200000) S.c5At = 0; throw e; } }
  if (!S.c1.length || Date.now() - (S.c1OkAt || 0) > 600000) throw new Error('1-minute candles missing or older than 10 min: report not posted');
  if (!S.c5.length || Date.now() - (S.c5OkAt || 0) > 7200000) throw new Error('5-minute candles missing or older than 2 h: report not posted');
  // Bounty report (Brainrot_GG, 10 Dec): a successful fetch can still return old candles. Check the newest candle itself,
  // and never accept a series that goes back in time.
  const t1 = Number(S.c1.at(-1)?.t), t5 = Number(S.c5.at(-1)?.t);
  if (!(Date.now() - t1 <= 600000)) throw new Error('newest 1-minute candle older than 10 min (provider lag): report not posted');
  if (!(Date.now() - t5 <= 7200000)) throw new Error('newest 5-minute candle older than 2 h (provider lag): report not posted');
  if (t1 < (S.c1Newest || 0) || t5 < (S.c5Newest || 0)) throw new Error('candle series went back in time: report not posted');
  S.c1Newest = t1; S.c5Newest = t5;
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
  // 1. Rolling minimum over the window (band by band; the minimum of cumulative curves is still cumulative).
  // Bounty report (9 Dec evening): a sample enters the window only AFTER every check above passed, so a rejected round
  // (walked book, zero price, absurd sigma or tail) can never press the depth down for the next 30 minutes.
  const now = Date.now(); HIST.push({ at: now, bands });
  while (HIST.length && now - HIST[0].at > DEPTH_WINDOW_MIN * 60000) HIST.shift();
  bands = bands.map((_, i) => HIST.reduce((m, h) => (h.bands[i] < m ? h.bands[i] : m), bands[i]));
  rep.bidDepthUsdE6 = bands.map(String);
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
    // Bounty report (9 Dec evening): the oracle's refusal is FLAGGED here; tick() never guesses it from the message text.
    if (e.rpcCode === 3 || /execution reverted/i.test(m)) throw oracleRejected('report refused by the oracle at gas estimate: ' + m);
    throw new Error('RPC problem at gas estimate (walk kept, retrying next tick): ' + m);
  })) * 13n / 10n;
  // keeper/sender.mjs: hash computed locally and tracked before broadcast, stuck nonce re-sent with a higher fee.
  // the version that got mined can be an earlier report on the same nonce (fee bump or stale replacement): use ITS price
  const { hash, meta } = await TX.send(data, gas, { price: Number(rep.priceE8) / 1e8, ts });
  LAST = { price: meta.price, ts: meta.ts };
  return hash;
}

const KQ = kntqAdapter(rpc, log);

// Bounty report (Brainrot_GG, 9 Dec): an external cross-check for the KNTQ/HYPE ratio. Hyperliquid spot KNTQ/USDC gives an
// implied ratio (KNTQ mid / HYPE price); the round is refused when the pool's median or live ratio is more than
// MAX_KNTQ_XDEV away from it, so a slow walk of the single Elysium pool can no longer become the posted price.
// Fail-closed: no Hyperliquid KNTQ book, a wide spread or a missing pair means no KNTQ report.
const MAX_KNTQ_XDEV = Number(env.MAX_KNTQ_XDEV || 0.05), MAX_KNTQ_SPREAD = Number(env.MAX_KNTQ_SPREAD || 0.02);
// Bounty report (9 Dec evening): the Hyperliquid book is read as a depth-weighted price for XBOOK_USD on each side, so a
// few dollars of dust inside a wide real spread can neither pass the spread gate nor steer the implied ratio.
const XBOOK_USD = Number(env.KNTQ_XBOOK_USD || 500);
if (!(MAX_KNTQ_XDEV > 0.001 && MAX_KNTQ_XDEV <= 0.2) || !(MAX_KNTQ_SPREAD > 0.0005 && MAX_KNTQ_SPREAD <= 0.1) || !(XBOOK_USD >= 50 && XBOOK_USD <= 1e6)) { console.error('Config MAX_KNTQ_XDEV / MAX_KNTQ_SPREAD / KNTQ_XBOOK_USD out of range: not starting.'); process.exit(1); }
async function hlInfo(body) {
  const r = await fetch(HL.info, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Hyperliquid API answered HTTP ${r.status}`);
  return r.json();
}
// Bounty report (Rabbit, GHSA-rqgc, 10 Dec): the pair is found by token name but must be the ONLY match, may be pinned
// with KNTQ_SPOT_PAIR (e.g. "@334": then it must also be that pair), and is re-checked every 30 minutes instead of
// being trusted for the life of the process, so a renamed or delisted pair is noticed.
const KNTQ_SPOT_PAIR = (env.KNTQ_SPOT_PAIR || '').trim();
let KNTQ_SPOT = null, KNTQ_SPOT_AT = 0;
async function kntqSpot() {
  if (KNTQ_SPOT && Date.now() - KNTQ_SPOT_AT < 30 * 60000) return KNTQ_SPOT;
  const m = await hlInfo({ type: 'spotMeta' });
  const tok = i => (m.tokens || []).find(t => t.index === i)?.name;
  const all = (m.universe || []).filter(u => tok(u.tokens?.[0]) === 'KNTQ' && tok(u.tokens?.[1]) === 'USDC');
  KNTQ_SPOT = null;
  if (all.length !== 1) throw new Error(`Hyperliquid spot KNTQ/USDC: ${all.length} matching pairs: KNTQ report not posted`);
  if (KNTQ_SPOT_PAIR && all[0].name !== KNTQ_SPOT_PAIR) throw new Error(`Hyperliquid spot KNTQ/USDC is ${all[0].name}, pinned ${KNTQ_SPOT_PAIR}: KNTQ report not posted`);
  if (all[0].name !== KNTQ_SPOT_LOGGED) { log(`cross-check venue: Hyperliquid spot KNTQ/USDC (${all[0].name})`); KNTQ_SPOT_LOGGED = all[0].name; }
  KNTQ_SPOT = all[0].name; KNTQ_SPOT_AT = Date.now();
  return KNTQ_SPOT;
}
let KNTQ_SPOT_LOGGED = null;
// Average price to fill `usd` dollars on one side of a Hyperliquid book; null if the side holds less than that.
function vwap(levels, usd) {
  let need = usd, cost = 0, qty = 0;
  for (const l of levels) {
    if (!(l.px > 0 && l.sz > 0)) continue;
    const take = Math.min(l.sz, need / l.px);
    qty += take; cost += take * l.px; need -= take * l.px;
    if (need <= 1e-9) return cost / qty;
  }
  return null;
}
const XHIST = [];   // { at, v }: implied ratios of the rounds that were committed, same window as the pool median
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
async function crossCheck(k) {
  // Bounty report (9 Dec evening): KNTQ and HYPE are read from Hyperliquid at the same moment, so a fast HYPE move during
  // the ~40 pool quotes can no longer create a false gap.
  const [b, hb] = await Promise.all([book(await kntqSpot()), book('HYPE')]);
  const bid = vwap(b.bids, XBOOK_USD), ask = vwap(b.asks, XBOOK_USD);
  if (!(bid > 0 && ask > 0 && ask >= bid)) throw new Error(`Hyperliquid KNTQ book holds less than $${XBOOK_USD} per side: KNTQ report not posted`);
  const hb0 = hb.bids[0]?.px, ha0 = hb.asks[0]?.px;
  if (!(hb0 > 0 && ha0 > 0 && ha0 >= hb0)) throw new Error('Hyperliquid HYPE book empty: KNTQ report not posted');
  const mid = (bid + ask) / 2, hypeUsd = (hb0 + ha0) / 2;
  if ((ask - bid) / mid > MAX_KNTQ_SPREAD) throw new Error(`Hyperliquid KNTQ spread ${((ask - bid) / mid * 100).toFixed(2)}% too wide for $${XBOOK_USD}: KNTQ report not posted`);
  const implied = mid / hypeUsd;
  // Bounty report (9 Dec evening): live against live, median against median. Comparing the pool's 30-minute median with
  // the LIVE Hyperliquid price froze KNTQ for ~32 minutes after any normal 5% move (the median lags by design, and the
  // vetoed samples could never let it catch up). Now:
  //   1. the live pool ratio must be within MAX_KNTQ_XDEV of the live Hyperliquid ratio (this alone stops a pool walk:
  //      every step of a walk is a live gap);
  //   2. the pool median must be within MAX_KNTQ_XDEV of the median of Hyperliquid ratios over the SAME committed rounds,
  //      so a real move that both venues make together lags equally on both sides and passes.
  const now = k.now ?? Date.now();   // the pool sample's own timestamp, so both windows prune the same rounds
  while (XHIST.length && now - XHIST[0].at > RATIO_WINDOW_MIN * 60000) XHIST.shift();
  const live = Math.abs(k.mid / implied - 1);
  if (live > MAX_KNTQ_XDEV) throw new Error(`KNTQ pool ratio ${(live * 100).toFixed(2)}% away from Hyperliquid spot (implied ${implied.toFixed(6)}): report not posted`);
  const xMed = median([...XHIST.map(x => x.v), implied]);
  const lag = Math.abs(k.median / xMed - 1);
  if (lag > MAX_KNTQ_XDEV) throw new Error(`KNTQ pool median ${(lag * 100).toFixed(2)}% away from the Hyperliquid median: report not posted`);
  // Bounty report (9 Dec evening): KNTQ's volatility ceilings are checked here, BEFORE the sample is committed.
  if (k.sigma > MAX_SIGMA || k.tail > MAX_TAIL) throw new Error(`KNTQ sigma ${k.sigma} / tail ${k.tail} above the ceiling: report not posted`);
  XHIST.push({ at: now, v: implied });   // nothing after the veto can refuse the round, so XHIST and the pool median stay in step
  return { implied, dev: Math.max(live, lag) };
}

async function measure() {
  const h = await measureHype();
  let x = null;
  const k = await KQ.report(h, bps => bandDepthAt(h.rawDepthUsdE6 || h.bidDepthUsdE6, bps), async m => { x = await crossCheck(m); });
  log(`KNTQ pool ${k.meta.mid.toFixed(5)} (median ${k.meta.median.toFixed(5)}, ${k.meta.samples} samples) · Hyperliquid ${x.implied.toFixed(5)} (${(x.dev * 100).toFixed(2)}% apart) · depth within 200 bps $${Math.round(Number(k.bidDepthUsdE6[4]) / 1e6)}`);
  delete k.meta; return k;
}

const TX = makeSender({ rpc, key: KEY, from: KEEPER, to: SOURCE, chainId: CHAIN_ID, log });

let busy = false;
// Hyperliquid answers 429 when the API weight of this server's IP is used up (a shared cloud IP counts other users too).
// Retrying every tick keeps the IP over the limit, so the keeper backs off: 1, 2, 4 … up to 8 minutes, reset on success.
let rateWait = 0, rateUntil = 0, rateAt = 0;
async function tick() {
  if (busy || Date.now() < rateUntil) return; busy = true;
  // Bounty report (Saroka, 9 Dec): never run two ticks in parallel. A step stuck for 3 minutes ends the process and
  // Railway restarts it clean. Bounty report (9 Dec evening): the 3-minute guard is re-armed for EACH step (measure,
  // every walk step), so a long multi-step walk during a crash is never cut in half.
  let guard;
  const arm = () => { clearTimeout(guard); guard = setTimeout(() => { log('error: one keeper step took longer than 3 minutes, restarting the keeper'); process.exit(1); }, 180000); };
  arm();
  try {
    const pend = await TX.checkPending();
    if (pend.state === 'waiting') { log('waiting for pending report', (TX.pending()?.txs || []).slice(-1)[0]?.hash || ''); return; }
    if (pend.state === 'stuck') log('pending report stuck past the stale limit: measuring a fresh report to replace it');
    if (pend.state === 'confirmed') { LAST = { price: pend.meta.price, ts: pend.meta.ts }; log('pending report confirmed', pend.hash); }
    else if (pend.state === 'failed') { LAST = null; log('pending report failed · walk reset'); }
    else if (pend.state === 'unknown') {
      // Bounty report (Brainrot_GG, 9 Dec night): the nonce was used by one of our own signed reports. With one candidate
      // that is the stored price. With several, the stored value must match one of OUR reports exactly (an RPC can only
      // pick among prices this keeper signed itself); otherwise the walk resets.
      let pick = pend.metas.length === 1 ? pend.metas[0] : null;
      if (!pick) { const raw = rawOk ? await onchainRaw() : null; pick = raw && pend.metas.find(m => m.ts === raw.ts && Math.abs(m.price - raw.price) < 1e-8) || null; }
      LAST = pick ? { price: pick.price, ts: pick.ts } : null;
      log('pending report mined without a receipt', pick ? `· walk anchored at ${pick.price}` : '· walk reset');
    }
    const rep = await measure();
    rateWait = 0;   // Hyperliquid answered this round
    arm();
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
      arm();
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
    // Bounty report (9 Dec night): the backoff only doubles when Hyperliquid has not answered since the last 429;
    // a 429 after successful calls (warm-up, a refused round) starts again at 1 minute.
    if (e.kind === 'rate') { rateWait = (hlStatus.last > rateAt || !rateWait) ? 60000 : Math.min(rateWait * 2, 480000); rateAt = Date.now(); rateUntil = Date.now() + rateWait; log('error:', m, `· pausing Hyperliquid calls for ${rateWait / 60000} min`); return; }
    // a refused step means our memory and the oracle disagree: forget it and post the real price next time
    // Bounty report (9 Dec evening): only a flagged oracle refusal resets the walk, never an RPC text that says 'rejected'.
    if (e.oracleRejected && LAST) { LAST = null; log('error:', m, '· walk reset'); }
    else log('error:', m, !LAST && e.oracleRejected ? '· if the price moved more than 20% while the keeper was down, run the R-07 runbook' : '');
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
