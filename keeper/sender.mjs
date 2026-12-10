// Transaction sender shared by the three Isobath keepers (bounty reports, 9 Dec 2026 evening; v2 same night).
//  - The transaction hash is computed locally (keccak256 of the signed raw tx) and recorded BEFORE it is broadcast,
//    so a timeout or a 502 after the node accepted it can never leave a live report untracked.
//  - Every hash is tracked with its own report (price, timestamp): whichever version gets mined, the keeper learns
//    exactly which price the oracle stored.
//  - A stuck transaction is never abandoned: after BUMP_AFTER_S seconds unmined, the same report is re-sent on the SAME
//    nonce with a higher fee. Fees are committed only once the node accepted the replacement, so refused bumps cannot
//    ratchet the fee up (v2). An "underpriced" answer keeps the pending state and the next bump goes higher (v2).
//  - After STALE_S seconds the pending report is old news: the runner measures again and the new report REPLACES the
//    stuck one on the same nonce (v2 escape hatch), instead of waiting forever.
//  - Receipt polling runs on a wall-clock deadline, with a short timeout per call and all hashes checked in parallel (v2).
//  - v3 (bounty report, Brainrot_GG, 10 Dec): the fee ceiling is computed from NETWORK values only (20x the first fee,
//    or 4x the current gas price + the current network tip), never from the ratcheted tip, and it never goes above what
//    the keeper's balance can pay. At the ceiling the keeper stops raising: it re-sends the last accepted transaction
//    as it is (same hash, so a dropped transaction comes back) and waits. A stale replacement restarts the stale clock,
//    so it is tried once per STALE_S, not on every tick.
//  - Errors carry flags instead of being recognised by their text: e.oracleRejected is set only when the oracle itself
//    refused the report (execution revert at gas estimate, or a mined transaction with status 0).
import { signTx1559, keccak256 } from '../js/evm.js';

const env = process.env;
const BUMP_AFTER_S = Number(env.BUMP_AFTER_S || 90), STALE_S = Number(env.STALE_S || 600);
const RCPT_TIMEOUT_MS = 4000, MAX_FEE_MULT = 20n;
if (!(BUMP_AFTER_S >= 20 && BUMP_AFTER_S <= 600)) throw new Error(`Config BUMP_AFTER_S=${BUMP_AFTER_S} is not a number between 20 and 600: not starting`);
if (!(STALE_S >= BUMP_AFTER_S && STALE_S <= 3600)) throw new Error(`Config STALE_S=${STALE_S} must be between BUMP_AFTER_S and 3600: not starting`);

export const oracleRejected = m => Object.assign(new Error(m), { oracleRejected: true });
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
const bmax = (a, b) => (a > b ? a : b);

export function makeSender({ rpc, key, from, to, chainId, log }) {
  // P: { nonce, txs: [{ hash, meta }], last: { data, gas, meta }, acc: fees accepted, tried: fees last tried,
  //      firstMaxFee, firstAt, sentAt, unseen }
  let P = null;

  async function network() {
    const price = BigInt(await rpc('eth_gasPrice', []));
    let tip; try { tip = BigInt(await rpc('eth_maxPriorityFeePerGas', [])); } catch { tip = price / 10n; }
    let balance = null; try { balance = BigInt(await rpc('eth_getBalance', [from, 'latest'])); } catch {}
    return { price, tip: tip < 1n ? 1n : tip, balance };
  }
  // The next fee: the current network fee, and +25% over anything already tried on this nonce, up to a ceiling made of
  // network values only. Returns null when no fee under the ceiling can replace the accepted one (a replacement must be
  // at least +10% on both fields): the keeper then waits instead of escalating (v3).
  function nextFees(g, gas) {
    const base = [P.acc, P.tried].filter(Boolean).reduce((m, f) => (!m || f.maxFee > m.maxFee ? f : m), null);
    let cap = bmax(P.firstMaxFee * MAX_FEE_MULT, g.price * 4n + g.tip);
    if (g.balance != null && gas > 0n && g.balance / gas < cap) cap = g.balance / gas;   // never offer more than it can pay
    let tip = bmax(g.tip, base ? base.tip * 125n / 100n + 1n : 0n);
    let maxFee = bmax(g.price * 2n + g.tip, base ? base.maxFee * 125n / 100n + 1n : 0n);
    if (maxFee > cap) maxFee = cap;
    if (tip > maxFee) tip = maxFee;
    if (P.acc && (maxFee < P.acc.maxFee * 110n / 100n + 1n || tip < P.acc.tip * 110n / 100n + 1n)) return null;
    if (maxFee < g.price) throw new Error(`keeper balance too low to pay gas (${g.balance} wei): refill it`);
    return { tip, maxFee };
  }
  // at the ceiling: send the last accepted transaction again, unchanged (same hash, "already known" is fine)
  async function resendAccepted() {
    if (!P.accRaw) return;
    try { await rpc('eth_sendRawTransaction', [P.accRaw]); } catch (e) { if (e.rpcCode === undefined) return; }
  }

  // returns the hash, or null when the node said "underpriced" (P kept, the next bump goes higher)
  async function broadcast(data, gas, meta, f) {
    const raw = signTx1559({ chainId, nonce: P.nonce, maxPriorityFeePerGas: f.tip, maxFeePerGas: f.maxFee, gas, to, value: 0n, data }, key);
    const hash = keccak256(raw).toLowerCase();
    P.txs.push({ hash, meta }); P.tried = f; P.last = { data, gas, meta };     // tracked BEFORE the network call
    try { await rpc('eth_sendRawTransaction', [raw]); }
    catch (e) {
      const m = e.message || String(e);
      if (e.rpcCode !== undefined && !/already known|known transaction|already imported/i.test(m)) {
        P.txs.pop();                                                            // the node answered and refused this one
        if (/underpriced|fee too low|replacement/i.test(m)) { P.sentAt = Date.now(); return null; }
        if (!P.txs.length) P = null;
        throw new Error('transaction refused by the node: ' + m);
      }
      log('broadcast answer lost (' + m + '), tracking ' + hash + ' anyway');
    }
    P.acc = f; P.accRaw = raw; P.sentAt = Date.now();                           // committed only once sent
    return hash;
  }

  async function receiptOf() {
    const rs = await Promise.all(P.txs.map(tx => withTimeout(rpc('eth_getTransactionReceipt', [tx.hash]), RCPT_TIMEOUT_MS).then(rc => rc && { rc, tx }, () => null)));
    return rs.find(Boolean) || null;
  }

  /** Sends one report and waits up to waitS seconds (wall clock). Returns { hash, meta } of the version that got mined. */
  async function send(data, gas, meta, waitS = 45) {
    const g = await network();
    if (P) {
      if (Date.now() - P.firstAt < STALE_S * 1000) throw new Error('a report transaction is still pending: not sending another');
      log(`report on nonce ${P.nonce} stuck for ${Math.round((Date.now() - P.firstAt) / 1000)}s: replacing it with a fresh report`);
      P.firstAt = Date.now();                                                   // next stale attempt in STALE_S, not every tick (v3)
    } else {
      const nonce = BigInt(await rpc('eth_getTransactionCount', [from, 'latest']));
      P = { nonce, txs: [], acc: null, tried: null, firstMaxFee: g.price * 2n + g.tip, firstAt: Date.now(), sentAt: Date.now(), unseen: 0 };
    }
    let f;
    try { f = nextFees(g, BigInt(gas)); } catch (e) { if (!P.txs.length) P = null; throw e; }
    if (!f) { P.sentAt = Date.now(); await resendAccepted(); throw new Error('pending report already at the fee ceiling: waiting for it to be mined'); }
    const hash = await broadcast(data, gas, meta, f);
    if (!hash) throw new Error('fee too low for the node: raising it next tick');
    const deadline = Date.now() + waitS * 1000;
    while (Date.now() < deadline) {
      const r = await receiptOf();
      if (r) {
        P = null;
        if (r.rc.status !== '0x1') throw oracleRejected('report rejected by the oracle: ' + r.tx.hash);
        return { hash: r.tx.hash, meta: r.tx.meta };
      }
      await new Promise(res => setTimeout(res, 1000));
    }
    throw new Error('transaction still pending: ' + hash);
  }

  /** Call at the start of every tick. state: 'none' | 'waiting' | 'stuck' | 'confirmed' | 'failed' | 'unknown'. */
  async function checkPending() {
    if (!P) return { state: 'none' };
    const r = await receiptOf();
    if (r) { P = null; return { state: r.rc.status === '0x1' ? 'confirmed' : 'failed', meta: r.tx.meta, hash: r.tx.hash }; }
    const mined = BigInt(await rpc('eth_getTransactionCount', [from, 'latest']));
    if (mined > P.nonce) {
      // the nonce is used but none of our hashes shows a receipt: give the RPC a few more looks before giving up
      if (++P.unseen < 4) return { state: 'waiting' };
      // Bounty report (Brainrot_GG, 9 Dec night): the nonce IS used, so one of OUR reports is stored. Hand back every
      // distinct report signed on this nonce; the runner keeps the walk anchor instead of resetting it.
      const metas = [...new Map(P.txs.map(tx => [`${tx.meta.price}@${tx.meta.ts}`, tx.meta])).values()];
      P = null; return { state: 'unknown', metas };
    }
    if (Date.now() - P.firstAt >= STALE_S * 1000) return { state: 'stuck' };     // the runner sends a fresh report on this nonce
    if (Date.now() - P.sentAt >= BUMP_AFTER_S * 1000 && P.last) {
      try {
        const f = nextFees(await network(), BigInt(P.last.gas));
        if (!f) { P.sentAt = Date.now(); await resendAccepted(); log(`report on nonce ${P.nonce} at the fee ceiling: re-sent unchanged, waiting`); return { state: 'waiting' }; }
        const h = await broadcast(P.last.data, P.last.gas, P.last.meta, f);
        log(h ? `report stuck ${Math.round((Date.now() - P.firstAt) / 1000)}s, re-sent nonce ${P.nonce} with a higher fee: ${h}` : 'fee bump refused as underpriced: going higher next time');
      } catch (e) { log('fee bump not accepted:', e.message || e); if (!P) return { state: 'unknown' }; }
    }
    return { state: 'waiting' };
  }

  return { send, checkPending, pending: () => P };
}
