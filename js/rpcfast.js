// Shared fast RPC helpers: batched JSON-RPC and a quick deploy-block search.
import { ELYSIUM } from './config.js';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rpcOnce(method, params) {
  const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (r.status === 429) throw new Error('rate limit');
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
// One read with retries (rate limits and timeouts on the public RPC are common). Throws if it never succeeds.
async function rpc(method, params, tries = 4) {
  for (let i = 0; ; i++) {
    try { return await rpcOnce(method, params); }
    catch (e) { if (i >= tries - 1 || /revert|execution/i.test(e.message || '')) throw e; await sleep(500 * 2 ** i); }
  }
}
// Many reads in few HTTP requests (JSON-RPC batches of 10). Any item that fails is retried on its own.
// A read that still fails comes back as undefined, never as a fake zero, so callers keep their last good value.
let batchOk = true;
export async function rpcBatch(reqs) {
  const out = new Array(reqs.length);
  if (batchOk) {
    for (let s = 0; s < reqs.length; s += 10) {
      const part = reqs.slice(s, s + 10);
      try {
        const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
          body: JSON.stringify(part.map(([method, params], id) => ({ jsonrpc: '2.0', id: s + id, method, params }))) });
        const j = r.ok ? await r.json() : null;
        if (Array.isArray(j)) { for (const x of j) if (!x.error && x.result != null) out[x.id] = x.result; }
        else if (s === 0) { batchOk = false; break; }
      } catch {}
      if (s + 10 < reqs.length) await sleep(80);
    }
  }
  for (let i = 0; i < reqs.length; i++) {
    if (out[i] !== undefined) continue;
    try { out[i] = await rpc(reqs[i][0], reqs[i][1]); } catch { out[i] = undefined; }
    await sleep(60);
  }
  return out;
}
// Deploy block of a contract: k-ary search with batched eth_getCode (about 6 round trips instead of 25). Cached per browser.
export async function firstBlock(addr, latest) {
  const key = 'isobath.deployBlock.' + addr.toLowerCase();
  try { const c = localStorage.getItem(key); if (c) return +c; } catch {}
  let lo = 0, hi = latest;
  while (hi - lo > 1) {
    const step = Math.max(1, Math.ceil((hi - lo) / 16)), probes = [];
    for (let b = lo + step; b < hi; b += step) probes.push(b);
    if (!probes.length) break;
    const codes = await rpcBatch(probes.map(b => ['eth_getCode', [addr, '0x' + b.toString(16)]]));
    let nlo = lo, nhi = hi;
    if (codes.some(c => c === undefined)) throw new Error('Could not read Elysium');
    probes.forEach((b, i) => { const has = codes[i] && codes[i] !== '0x'; if (has && b < nhi) nhi = b; if (!has && b > nlo) nlo = b; });
    if (nlo === lo && nhi === hi) break;
    lo = nlo; hi = nhi;
  }
  try { localStorage.setItem(key, String(hi)); } catch {}
  return hi;
}
