// KEEPER — posts signed DepthReports for HYPE to KeeperDepthSource. Runs inside the site, in one of two modes:
//  • rehearsal (rehearsal.js present): local Anvil fork, unlocked test account, posts every 20 s.
//  • live (oracle.mainnet.js + keeper.local.js present, written by mainnet/deploy-oracle.sh): the real Elysium chain.
//    Signs its own transactions with a small, dedicated keeper key that only ever holds a little HYPE for gas,
//    and posts only when the price moved more than 0.5% or the last report is older than 50 minutes.
import { REHEARSAL, LIVE_ORACLE, KEEPER_LOCAL } from './config.js';
import { report } from './oracle.js';
import { sign, signTx1559 } from './evm.js';

// Since 3 Dec 2026 the live keeper runs only on the server (keeper/run.mjs), which carries the sanity guards
// (min depth, sigma and tail bounds, zero price, 5-minute heartbeat). The browser never signs on mainnet: it only
// posts in rehearsal and otherwise watches (credit: @Brainrot_GG).
const LIVE = false;
const T = REHEARSAL
  ? { mode: 'rehearsal', rpc: REHEARSAL.rpc, source: REHEARSAL.source, marketId: REHEARSAL.marketId, keeper: REHEARSAL.keeper, key: REHEARSAL.keeperKey, every: 20000 }
  : LIVE ? { mode: 'live', rpc: LIVE_ORACLE.rpc, source: LIVE_ORACLE.source, marketId: LIVE_ORACLE.marketId, keeper: KEEPER_LOCAL.address, key: KEEPER_LOCAL.key, chainId: LIVE_ORACLE.chainId, every: 30000 }
  : LIVE_ORACLE ? { mode: 'watch', rpc: LIVE_ORACLE.rpc, source: LIVE_ORACLE.source, marketId: LIVE_ORACLE.marketId, every: 30000 }   // public site: read-only
  : null;
const DEVIATION = 0.005, HEARTBEAT_S = 3000;

const hex64 = v => BigInt(v).toString(16).padStart(64, '0');
export const keeperStatus = { mode: T?.mode || null, source: T?.source || null, last: 0, err: '', posts: 0, onchainPrice: null, onchainTs: 0, gasLeft: null, waiting: '' };

async function rpc(method, params) {
  const res = await fetch(T.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
// ABI words for (bytes32 market, DepthReport r): the struct is all static types, so it is encoded inline.
const encodeReport = (rep, ts) => [T.marketId, ts, ts * 1000, rep.priceE8, rep.sigma1mBpsE2, rep.tailBpsPerHour, ...rep.bidDepthUsdE6].map(hex64).join('');

async function readOnchain() {   // latest(bytes32) -> (timestamp, hcTime, priceE8, …); reverts while there is no fresh report
  try {
    const r = await rpc('eth_call', [{ to: T.source, data: '0x79feb107' + hex64(T.marketId) }, 'latest']);
    const w = i => BigInt('0x' + r.slice(2 + i * 64, 66 + i * 64));
    return { ts: Number(w(0)), price: Number(w(2)) / 1e8 };
  } catch { return null; }
}

async function waitReceipt(hash) {
  for (let i = 0; i < 60; i++) {
    const rc = await rpc('eth_getTransactionReceipt', [hash]);
    if (rc) { if (rc.status !== '0x1') throw new Error('Report rejected by the oracle'); return rc; }
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error('Report transaction still pending');
}

async function post(rep, prevTs = 0) {
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  const ts = Math.max(parseInt(block.timestamp, 16) + 1, Math.floor(Date.now() / 1000) - 2, prevTs + 1);
  const body = encodeReport(rep, ts);
  const digest = await rpc('eth_call', [{ to: T.source, data: '0xa16626f3' + body }, 'latest']);
  const { v, r, s } = sign(digest, T.key);
  const data = '0xa1c9a8b7' + body + hex64(v) + hex64(r) + hex64(s);
  const call = { from: T.keeper, to: T.source, data };
  const gas = BigInt(await rpc('eth_estimateGas', [call])) * 13n / 10n;
  let hash;
  if (T.mode === 'rehearsal') hash = await rpc('eth_sendTransaction', [{ ...call, gas: '0x' + gas.toString(16) }]);
  else {
    const [nonce, gasPrice] = await Promise.all([rpc('eth_getTransactionCount', [T.keeper, 'pending']), rpc('eth_gasPrice', [])]);
    const raw = signTx1559({ chainId: T.chainId, nonce: BigInt(nonce), maxPriorityFeePerGas: 0n, maxFeePerGas: BigInt(gasPrice) * 2n, gas, to: T.source, value: 0n, data }, T.key);
    hash = await rpc('eth_sendRawTransaction', [raw]);
  }
  await waitReceipt(hash);
  keeperStatus.last = Date.now(); keeperStatus.posts++; keeperStatus.onchainPrice = Number(rep.priceE8) / 1e8; keeperStatus.onchainTs = ts;
}

export async function tick(asset, cfg) {
  if (!T) return;
  if (T.mode === 'watch') {
    const on = await readOnchain();
    if (on) { keeperStatus.onchainPrice = on.price; keeperStatus.onchainTs = on.ts; keeperStatus.err = ''; }
    else keeperStatus.err = 'no fresh report on-chain (the keeper is offline)';
    return;
  }
  if (!asset?.book || !asset?.risk) return;
  // Fail closed (bounty B6-F2): never re-post an old book with a fresh timestamp. If Hyperliquid data is older than
  // two minutes or the last fetch failed, skip; the on-chain report ages out and the market pauses, like the server keeper.
  if (!asset.updated || Date.now() - asset.updated > 120000 || asset.err) { keeperStatus.err = 'Market data is stale: report not posted'; return; }
  const rep = report('HYPE', { book: asset.book, candles: asset.candles, c5: asset.c5 }, asset.risk, cfg);
  if (rep.bidDepthUsdE6.length !== 6) throw new Error('Depth bands not ready');
  { const b = rep.bidDepthUsdE6.map(BigInt); if (b.some((x, i) => x <= 0n || (i > 0 && x < b[i - 1]))) throw new Error('Empty or broken depth: report not posted'); }   // F-01
  if (T.mode === 'live') {
    keeperStatus.gasLeft = Number(BigInt(await rpc('eth_getBalance', [T.keeper, 'latest']))) / 1e18;
    const on = await readOnchain();
    if (on) { keeperStatus.onchainPrice = on.price; keeperStatus.onchainTs = on.ts; }
    const price = Number(rep.priceE8) / 1e8;
    const moved = on ? Math.abs(price - on.price) / on.price : Infinity;
    const age = on ? Date.now() / 1000 - on.ts : Infinity;
    if (moved < DEVIATION && age < HEARTBEAT_S) { keeperStatus.waiting = `price within ${(DEVIATION * 100).toFixed(1)}% of the on-chain report`; keeperStatus.err = ''; return; }
    // The oracle rejects jumps over 20%: step toward the real price, at most 19% per post (one step per tick).
    if (on && moved > 0.19) {
      const p = price > on.price ? on.price * 1.19 : on.price * 0.81;
      keeperStatus.waiting = `stepping toward ${price.toFixed(3)}`;
      await post({ ...rep, priceE8: BigInt(Math.round(p * 1e8)) }, on.ts);
      keeperStatus.err = ''; return;
    }
  }
  keeperStatus.waiting = '';
  await post(rep);
  keeperStatus.err = '';
}

export function startKeeper(getAsset, getCfg, onChange) {
  if (!T) return;
  let busy = false;
  const run = async () => {
    if (busy) return; busy = true;
    try { await tick(getAsset(), getCfg()); } catch (e) { keeperStatus.err = e.message || String(e); }
    busy = false; onChange?.();
  };
  setTimeout(run, T.mode === 'watch' ? 500 : 4000); setInterval(run, T.every);
}
