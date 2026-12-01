// Live protocol stats, read straight from Elysium. Every number links to something anyone can check on the explorer.
import { ELYSIUM, DEPLOYMENTS, LIVE_ORACLE } from './config.js';
import { loadHistory } from './docs.js';

export const ISOB = {
  token: '0x23e65C8A6fDe43045673ff60f6d48Fa73d41fe6d',
  burnAddress: '0x0000000000000000000000000000000000000001',
  burnTx: '0x1b6af89850cc9eff18e67a3f65702b827a8ca4f72bb3f13ce22544ce1a61ff60',
  buy: 'https://app.ascendlaunch.xyz/tokens/0x23e65C8A6fDe43045673ff60f6d48Fa73d41fe6d',
  chart: 'https://dexscreener.com/elysium/0x23e65C8A6fDe43045673ff60f6d48Fa73d41fe6d',
};
const SEL = {
  totalAssets: '0x01e1d114', totalDebt: '0xfc7b9c18', totalCollateral: '0x4ac8eb5f', borrowRate: '0x256ac71d',
  supplyCap: '0x8f770ad0', collateralCapUsd: '0x4006d4a1', open: '0xfcfff16f', debtOf: '0xd283e75f',
  totalSupply: '0x18160ddd', balanceOf: '0x70a08231',
};
const TOPIC_BORROWED = '0xeae9cfbc77fdd40ca899f36b608256063b2bc9d8178b0220f7ad513e178d6730';
const pad = a => a.replace(/^0x/, '').toLowerCase().padStart(64, '0');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function rpc(method, params) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (r.status === 429) throw new Error('rate limit');
      const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
    } catch (e) { if (i >= 3 || !/rate|429|limit|timeout|fetch/i.test(e.message || '')) throw e; await sleep(700 * 2 ** i); }
  }
}
const call = async (to, data) => { const r = await rpc('eth_call', [{ to, data }, 'latest']); await sleep(60); return BigInt(r && r !== '0x' ? r : '0x0'); };

const S = { d: null, err: '', busy: false, at: 0 };

async function firstBlock(addr, latest) {
  const key = 'isobath.deployBlock.' + addr.toLowerCase();
  try { const c = localStorage.getItem(key); if (c) return +c; } catch {}
  let lo = 0, hi = latest;
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); const code = await rpc('eth_getCode', [addr, '0x' + mid.toString(16)]); if (code && code !== '0x') hi = mid; else lo = mid + 1; }
  try { localStorage.setItem(key, String(lo)); } catch {}
  return lo;
}
async function borrowLogs(addr, from, to) {
  try { return await rpc('eth_getLogs', [{ address: addr, topics: [TOPIC_BORROWED], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }]); }
  catch (e) { if (to - from < 1000) throw e; const m = Math.floor((from + to) / 2); return [...await borrowLogs(addr, from, m), ...await borrowLogs(addr, m + 1, to)]; }
}

// Loads in three stages and calls onUpdate after each, so the fast numbers appear first.
export async function loadStats(onUpdate = () => {}) {
  if (S.busy || Date.now() - S.at < 30000) return S;
  S.busy = true;
  const d = S.d ? { ...S.d } : {};
  const M = DEPLOYMENTS.markets?.HYPE?.market;
  const stage = async fn => { try { await fn(); S.d = { ...d }; S.err = ''; } catch (e) { S.err = e.message || 'Could not read Elysium'; } onUpdate(); };
  await stage(async () => {
    if (M) {
      d.supplied = Number(await call(M, SEL.totalAssets)) / 1e6;
      d.borrowed = Number(await call(M, SEL.totalDebt)) / 1e6;
      d.collateral = Number(await call(M, SEL.totalCollateral)) / 1e18;
      d.rate = Number(await call(M, SEL.borrowRate)) / 1e18;
      d.supplyCap = Number(await call(M, SEL.supplyCap)) / 1e6;
      d.collateralCap = Number(await call(M, SEL.collateralCapUsd)) / 1e6;
      d.open = (await call(M, SEL.open)) === 1n;
    }
    d.isobSupply = Number(await call(ISOB.token, SEL.totalSupply)) / 1e18;
    d.isobBurned = Number(await call(ISOB.token, SEL.balanceOf + pad(ISOB.burnAddress))) / 1e18;
  });
  await stage(async () => {
    const H = await loadHistory();
    if (H.rows?.length) { const last = H.rows[H.rows.length - 1]; d.reports = H.rows.length; d.lastPrice = last.price; d.lastTs = last.ts; d.firstTs = H.rows[0].ts; }
  });
  if (M) await stage(async () => {
    const latest = parseInt(await rpc('eth_blockNumber', []), 16);
    const from = await firstBlock(M, latest);
    const logs = await borrowLogs(M, from, latest);
    const who = [...new Set(logs.map(l => '0x' + l.topics[1].slice(26)))];
    let openLoans = 0;
    for (const a of who) if ((await call(M, SEL.debtOf + pad(a))) > 0n) openLoans++;
    d.borrowers = who.length; d.loans = openLoans; d.borrows = logs.length;
  });
  S.at = Date.now(); S.busy = false; return S;
}

const usd = v => v == null ? '—' : '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = (v, d = 0) => v == null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: d });
const pct = v => v == null ? '—' : (v * 100).toFixed(1) + '%';
const ago = ts => { const s = Math.max(0, Date.now() / 1000 - ts); return s < 90 ? Math.round(s) + 's' : s < 5400 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h'; };
const short = a => a.slice(0, 6) + '…' + a.slice(-4);
const ex = (path, text) => `<a class="n" href="${ELYSIUM.explorer}/${path}" target="_blank" rel="noopener">${text}</a>`;
const tile = (label, value, note = '') => `<div class="stat"><span class="faint">${label}</span><b class="n">${value}</b>${note ? `<small class="faint">${note}</small>` : ''}</div>`;

export function statsView() {
  const d = S.d || {}, M = DEPLOYMENTS.markets?.HYPE?.market;
  const util = d.supplied ? d.borrowed / d.supplied : (d.supplied === 0 ? 0 : null);
  const room = d.supplyCap != null && d.supplied != null ? Math.max(0, d.supplyCap - d.supplied) : null;
  const burnedPct = d.isobSupply ? d.isobBurned / d.isobSupply : null;
  const status = S.err && !S.d ? `<p class="faint">${S.err}. Retrying…</p>` : !S.d || S.busy ? '<p class="faint">Reading Elysium…</p>' : `<p class="faint" style="font-size:13px">Read live from Elysium (chain ${ELYSIUM.chainId}) · refreshes every 30 s · every figure is checkable on the explorer.</p>`;
  return `<section class="wrap" style="padding-top:40px">
    <div class="kicker">Protocol stats · live</div>
    <h1 style="font-size:clamp(34px,4vw,54px);max-width:20ch">Isobath, by the numbers.</h1>
    ${status}
    <h2 style="margin-top:34px">HYPE lending market</h2>
    <div class="stats">
      ${tile('USDC supplied', usd(d.supplied), d.supplyCap != null ? `cap ${usd(d.supplyCap)} · ${usd(room)} room left` : '')}
      ${tile('USDC borrowed', usd(d.borrowed), `utilisation ${pct(util)}`)}
      ${tile('WHYPE collateral', num(d.collateral, 4), d.collateralCap != null ? `cap ${usd(d.collateralCap)} of value` : '')}
      ${tile('Open loans', num(d.loans), d.borrows != null ? `${num(d.borrows)} ${d.borrows === 1 ? "borrow" : "borrows"} since launch` : '')}
      ${tile('Borrow APR', pct(d.rate), 'kinked utilisation curve')}
      ${tile('Market status', d.open == null ? '—' : d.open ? 'Open to all' : 'Allow-list', M ? ex('address/' + M, short(M)) : '')}
    </div>
    <h2 style="margin-top:34px">Depth oracle</h2>
    <div class="stats">
      ${tile('HYPE price on-chain', d.lastPrice ? '$' + d.lastPrice.toFixed(3) : '—', d.lastTs ? `written ${ago(d.lastTs)} ago` : '')}
      ${tile('Reports written', num(d.reports), d.firstTs ? `since ${new Date(d.firstTs * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : '')}
      ${tile('Oracle contract', LIVE_ORACLE ? ex('address/' + LIVE_ORACLE.source, short(LIVE_ORACLE.source)) : '—', 'keeper-signed · source verified')}
    </div>
    <h2 style="margin-top:34px">$ISOB</h2>
    <div class="stats">
      ${tile('Founder launch buy', 'Burned', ex('tx/' + ISOB.burnTx, 'burn transaction'))}
      ${tile('ISOB burned', num(d.isobBurned), burnedPct != null ? `${(burnedPct * 100).toFixed(2)}% of supply` : '')}
      ${tile('Official contract', ex('token/' + ISOB.token, short(ISOB.token)), `<a href="${ISOB.buy}" target="_blank" rel="noopener">Buy</a> · <a href="${ISOB.chart}" target="_blank" rel="noopener">Chart</a>`)}
    </div>
    <p class="note" style="margin-top:26px">Not financial advice. <a href="#docs-risks">Read the risks</a>.</p>
  </section>`;
}
