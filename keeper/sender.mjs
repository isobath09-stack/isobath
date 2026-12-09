// Transaction sender shared by the three Isobath keepers (bounty reports, 9 Dec 2026 evening).
//  - The transaction hash is computed locally (keccak256 of the signed raw tx) and recorded as PENDING BEFORE it is
//    broadcast. A timeout or a 502 after the node accepted it can no longer leave a live report untracked.
//    PENDING is cleared only on an explicit JSON-RPC refusal, never on a transport error.
//  - A stuck transaction is never abandoned: after BUMP_AFTER_S seconds unmined, the SAME nonce is re-sent with a higher
//    fee (same report), so later reports can never queue behind a gap. The priority fee is never zero.
//  - Errors carry flags instead of being recognised by their text: e.oracleRejected is set only when the oracle itself
//    refused the report (execution revert at gas estimate, or a mined transaction with status 0).
import { signTx1559, keccak256 } from '../js/evm.js';

const env = process.env;
const BUMP_AFTER_S = Number(env.BUMP_AFTER_S || 90);
const MAX_FEE_MULT = 20n;   // never pay more than 20x the first fee for one report
if (!(BUMP_AFTER_S >= 20 && BUMP_AFTER_S <= 600)) throw new Error(`Config BUMP_AFTER_S=${BUMP_AFTER_S} is not a number between 20 and 600: not starting`);

export const oracleRejected = m => Object.assign(new Error(m), { oracleRejected: true });

export function makeSender({ rpc, key, from, to, chainId, log }) {
  let P = null;   // { nonce, data, gas, tip, maxFee, firstMaxFee, hashes: [], sentAt, firstAt, meta, unseen }

  async function fees(minTip = 0n, minMax = 0n) {
    const gasPrice = BigInt(await rpc('eth_gasPrice', []));
    let tip = 0n;
    try { tip = BigInt(await rpc('eth_maxPriorityFeePerGas', [])); } catch { tip = gasPrice / 10n; }
    if (tip < 1n) tip = 1n;
    if (tip < minTip) tip = minTip;
    let maxFee = gasPrice * 2n + tip;
    if (maxFee < minMax) maxFee = minMax;
    return { tip, maxFee };
  }

  async function broadcast() {
    const raw = signTx1559({ chainId, nonce: P.nonce, maxPriorityFeePerGas: P.tip, maxFeePerGas: P.maxFee, gas: P.gas, to, value: 0n, data: P.data }, key);
    const hash = keccak256(raw).toLowerCase();
    P.hashes.push(hash); P.sentAt = Date.now();          // tracked BEFORE the network call
    try { await rpc('eth_sendRawTransaction', [raw]); }
    catch (e) {
      const m = e.message || String(e);
      if (e.rpcCode !== undefined && !/already known|known transaction|already imported/i.test(m)) {
        P.hashes.pop();                                   // the node answered and refused it: this one is not live
        if (!P.hashes.length) P = null;                   // nothing of ours is in flight for this nonce
        throw new Error('transaction refused by the node: ' + m);
      }
      log('broadcast answer lost (' + m + '), tracking ' + hash + ' anyway');
    }
    return hash;
  }

  async function receiptOf(hashes) {
    for (const h of hashes) {
      try { const rc = await rpc('eth_getTransactionReceipt', [h]); if (rc) return rc; } catch { /* flaky RPC: look again later */ }
    }
    return null;
  }

  /** Sends one report transaction and waits up to waitS seconds for it. Returns { hash, meta } once mined with status 1. */
  async function send(data, gas, meta, waitS = 60) {
    if (P) throw new Error('a report transaction is still pending: not sending another');
    const nonce = BigInt(await rpc('eth_getTransactionCount', [from, 'latest']));
    const { tip, maxFee } = await fees();
    P = { nonce, data, gas, tip, maxFee, firstMaxFee: maxFee, hashes: [], firstAt: Date.now(), meta, unseen: 0 };
    await broadcast();
    for (let i = 0; i < waitS; i++) {
      const rc = await receiptOf(P.hashes);
      if (rc) {
        const m = P.meta; P = null;
        if (rc.status !== '0x1') throw oracleRejected('report rejected by the oracle: ' + rc.transactionHash);
        return { hash: rc.transactionHash, meta: m };
      }
      await new Promise(res => setTimeout(res, 1000));
    }
    throw new Error('transaction still pending: ' + P.hashes[P.hashes.length - 1]);
  }

  /** Call at the start of every tick. Returns { state: 'none' | 'waiting' | 'confirmed' | 'failed' | 'unknown', meta }. */
  async function checkPending() {
    if (!P) return { state: 'none' };
    const rc = await receiptOf(P.hashes);
    if (rc) { const m = P.meta; P = null; return { state: rc.status === '0x1' ? 'confirmed' : 'failed', meta: m, hash: rc.transactionHash }; }
    const mined = BigInt(await rpc('eth_getTransactionCount', [from, 'latest']));
    if (mined > P.nonce) {
      // the nonce is used but none of our hashes shows a receipt: give the RPC a few more looks before giving up
      if (++P.unseen < 4) return { state: 'waiting', meta: P.meta };
      const m = P.meta; P = null; return { state: 'unknown', meta: m };
    }
    if (Date.now() - P.sentAt >= BUMP_AFTER_S * 1000) {
      const minTip = P.tip * 125n / 100n + 1n, minMax = P.maxFee * 125n / 100n + 1n;
      const f = await fees(minTip, minMax);
      if (f.maxFee > P.firstMaxFee * MAX_FEE_MULT) { log(`report ${P.hashes[0]} stuck, fee ceiling reached: waiting (refill or check the RPC)`); return { state: 'waiting', meta: P.meta }; }
      P.tip = f.tip; P.maxFee = f.maxFee;
      try { const h = await broadcast(); log(`report stuck ${Math.round((Date.now() - P.firstAt) / 1000)}s, re-sent nonce ${P.nonce} with a higher fee: ${h}`); }
      catch (e) { log('fee bump not accepted:', e.message || e); if (!P) return { state: 'unknown' }; }
    }
    return { state: 'waiting', meta: P && P.meta };
  }

  return { send, checkPending, pending: () => P };
}
