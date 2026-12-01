// Shared fast RPC helpers: batched JSON-RPC and a quick deploy-block search.
import { ELYSIUM } from './config.js';
async function rpc(method, params) {
  const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
// Many reads in one HTTP request (JSON-RPC batch). Falls back to one-by-one if the node refuses batches.
let batchOk = true;
export async function rpcBatch(reqs) {
  if (batchOk) {
    try {
      const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify(reqs.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))) });
      const j = await r.json();
      if (Array.isArray(j)) { const out = []; for (const x of j) out[x.id] = x.error ? null : x.result; return out; }
    } catch {}
    batchOk = false;
  }
  const out = [];
  for (const [m, p] of reqs) { try { out.push(await rpc(m, p)); } catch { out.push(null); } }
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
    probes.forEach((b, i) => { const has = codes[i] && codes[i] !== '0x'; if (has && b < nhi) nhi = b; if (!has && b > nlo) nlo = b; });
    if (nlo === lo && nhi === hi) break;
    lo = nlo; hi = nhi;
  }
  try { localStorage.setItem(key, String(hi)); } catch {}
  return hi;
}
