// On-chain lending: real reads from Elysium's RPC and real transactions signed in the user's wallet.
// Nothing here is simulated. A market exists only once its IsobathMarket address is set in DEPLOYMENTS.markets.
// Function selectors are keccak256 of the signatures in contracts/src/IsobathMarket.sol (computed with tools/keccak.py).
import { ELYSIUM, DEPLOYMENTS, REHEARSAL } from './config.js';

const SEL = {
  balanceOf: '0x70a08231', allowance: '0xdd62ed3e', approve: '0x095ea7b3', decimals: '0x313ce567',
  supply: '0x35403023', withdraw: '0x2e1a7d4d', deposit: '0xb6b55f25', borrow: '0xc5ebeaec', repay: '0x371fd8e6',
  withdrawCollateral: '0x6112fe2e', liquidate: '0xbcbaf487',
  shares: '0xce7c2ac2', collateralOf: '0x1aefb107', debtOf: '0xd283e75f', currentDebt: '0x884719f2', valueUsd: '0xa5f03823', quote: '0x7b998555', marketId: '0x6ed71ede', totalCollateral: '0x4ac8eb5f', caps: '0xc957012e', totalAssetsCurrent: '0x985580ed', totalShares: '0x3a98ef39', cash: '0x961be391', healthBps: '0x97b09b28',
  totalShares: '0x3a98ef39', allowed: '0xd63a8e11', open: '0xfcfff16f', supplyCap: '0x8f770ad0', collateralCapUsd: '0x4006d4a1', totalAssets: '0x01e1d114', totalDebt: '0xfc7b9c18', borrowRatePerYearE18: '0x256ac71d',
};
const pad = v => (typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '').toLowerCase()).padStart(64, '0');
const data = (sel, ...args) => sel + args.map(pad).join('');
const MAX = (1n << 256n) - 1n;

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Elysium's public RPC rate-limits bursts: reads go one at a time and back off on "rate limit" answers.
let queue = Promise.resolve();
function rpc(method, params) {
  const run = queue.then(() => rpcRetry(method, params));
  queue = run.catch(() => {}).then(() => sleep(60));
  return run;
}
async function rpcRetry(method, params) {
  for (let i = 0; ; i++) {
    try { return await rpcOnce(method, params); }
    catch (e) { if (i >= 4 || !/rate|429|limit/i.test(e.message || '')) throw e; await sleep(800 * 2 ** i); }
  }
}
async function rpcOnce(method, params) {
  const res = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (res.status === 429) throw new Error('rate limit');
  const j = await res.json();
  if (j.error) { const d = j.error.data; throw new Error(j.error.message + (d ? ' ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); }
  return j.result;
}
const read = async (to, d) => BigInt(await rpc('eth_call', [{ to, data: d }, 'latest']) || '0x0');

const marketOf = coin => DEPLOYMENTS.markets?.[coin] || null;   // { market, collateral, collateralSymbol }
const anyMarket = () => Object.values(DEPLOYMENTS.markets || {}).some(Boolean);

function parseUnits(str, dec) {
  const s = String(str).trim().replace(/,/g, '');
  if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') throw new Error('Enter a number');
  const [i, f = ''] = s.split('.');
  if (f.length > dec) throw new Error(`At most ${dec} decimals`);
  const v = BigInt(i || '0') * 10n ** BigInt(dec) + BigInt((f + '0'.repeat(dec)).slice(0, dec) || '0');
  if (v === 0n) throw new Error('Enter an amount above zero');
  return v;
}
const toNum = (v, dec) => Number(v) / 10 ** dec;

// Custom errors of IsobathMarket / KeeperDepthSource (selectors = first 4 bytes of keccak256 of the signature).
const ERRORS = {
  '0xe6ea35bd': 'Above your loan limit. To borrow: borrow less or deposit more. To withdraw: withdraw less or repay part of the loan first.',
  '0xa4875a49': 'Cap reached: during launch the market has a hard limit on total supply and collateral. Try a smaller amount.',
  '0x3d693ada': 'Private beta: this wallet is not on the allow-list yet. Withdraw and repay always stay open.',
  '0xf6a2c5e5': 'Not enough idle USDC in the market right now.',
  '0xf4560403': 'Enter an amount above zero.',
  '0xda1dae0c': 'This position is healthy and cannot be liquidated.',
  '0x90b8ec18': 'Token transfer failed — check your balance and approval.',
  '0xf37d94ed': 'The oracle has no price report yet.',
  '0xd7815800': 'The oracle price is stale: the keeper has not updated it recently.',
  '0x267df27a': 'The oracle reports no order-book depth right now. Try again in a few minutes.',
  '0xc149905d': 'The oracle has no valid price right now. Try again in a few minutes.',
  '0xfb5c9e45': 'Repay the whole loan first, then withdraw.',
  '0xed3ba6a6': 'Another action is still running. Wait a moment and try again.',
  '0xd8ac9325': 'This market is not set up in the risk engine.',
};
function explain(err) {
  // Wallets put the revert data in err.data (or deeper), and the message is often just "Internal JSON-RPC error".
  const str = x => (x == null ? '' : typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return ''; } })());
  for (const t of [err?.data, err?.error?.data, err?.info?.error?.data, err?.cause?.data, err?.message, err].map(str)) {
    const sel = (t.match(/0x[0-9a-fA-F]{8}(?![0-9a-fA-F])/) || [])[0];
    if (sel && ERRORS[sel.toLowerCase()]) return ERRORS[sel.toLowerCase()];
  }
  const m = String(err?.message || err || '');
  if (err?.code === 4001 || /user rejected|user denied|rejected the request/i.test(m)) return 'You rejected it in your wallet. Nothing was sent.';
  return m || 'Transaction failed';
}
// Amounts: a dot for decimals; a single comma is read as a decimal comma (0,5). Thousands separators are refused
// instead of guessed, so "1,000" can never be read as 1 (bounty report, RoadtoRich).
function normAmount(v) {
  let s = String(v ?? '').trim().replace(/\s/g, '');
  if (s.includes(',')) { if (s.includes('.') || /^\d{1,3}(,\d{3})+$/.test(s) || (s.match(/,/g) || []).length > 1) return null; s = s.replace(',', '.'); }
  return s;
}
const COMMA_MSG = 'Write the amount without thousands separators, for example 1000 or 0.5.';

const decCache = new Map();
async function decimalsOf(token) {
  if (!decCache.has(token)) decCache.set(token, Number(await read(token, SEL.decimals)));
  return decCache.get(token);
}

// Everything the UI shows about the connected wallet, read live from Elysium.
const chain = { account: null, wallet: null, positions: {}, err: '', at: 0 };

async function refresh(account) {
  chain.account = account;
  if (!account) { chain.wallet = null; chain.positions = {}; return chain; }
  try {
    const usdcDec = await decimalsOf(ELYSIUM.USDC);
    const [hype, whype, usdc] = await Promise.all([
      rpc('eth_getBalance', [account, 'latest']).then(BigInt),
      read(ELYSIUM.WHYPE, data(SEL.balanceOf, account)),
      read(ELYSIUM.USDC, data(SEL.balanceOf, account)),
    ]);
    chain.wallet = { HYPE: toNum(hype, 18), WHYPE: toNum(whype, 18), USDC: toNum(usdc, usdcDec) };
    const positions = {};
    for (const [coin, m] of Object.entries(DEPLOYMENTS.markets || {})) {
      if (!m?.market) continue;
      const cDec = await decimalsOf(m.collateral);
      const [isOpen, isAllowed, sCap, cCap] = await Promise.all([read(m.market, SEL.open), read(m.market, data(SEL.allowed, account)), read(m.market, SEL.supplyCap), read(m.market, SEL.collateralCapUsd)]); // a failed read shows an error instead of guessing 'open, allowed, caps 0'
      const [coll, debt, sh, ts, ta, td, rate, hb, cBal] = await Promise.all([
        read(m.market, data(SEL.collateralOf, account)), read(m.market, data(SEL.currentDebt, account)),   // includes pending interest
        read(m.market, data(SEL.shares, account)), read(m.market, SEL.totalShares), read(m.market, SEL.totalAssets),
        read(m.market, SEL.totalDebt), read(m.market, SEL.borrowRatePerYearE18), read(m.market, data(SEL.healthBps, account)),
        read(m.collateral, data(SEL.balanceOf, account)),
      ]);
      positions[coin] = {
        coll: toNum(coll, cDec), debt: toNum(debt, usdcDec), sharesRaw: sh,
        supplied: ts ? toNum(sh * ta / ts, usdcDec) : 0, totalAssets: toNum(ta, usdcDec), totalDebt: toNum(td, usdcDec),
        utilisation: ta ? Number(td) / Number(ta) : 0, borrowApr: Number(rate) / 1e18,
        open: isOpen === 1n, allowed: isOpen === 1n || isAllowed === 1n, supplyCap: toNum(sCap, usdcDec), collateralCapUsd: toNum(cCap, usdcDec),
        health: hb === MAX ? Infinity : Number(hb) / 1e4, collWallet: toNum(cBal, cDec), cDec, usdcDec, ts, ta,
      };
      // What the contract itself allows (bounty report, RoadtoRich): the oracle price, engine.quote() for this
      // position and the room left under the caps. If any read fails, the views fall back to the client estimate.
      try {
        const P = positions[coin], mid = await read(m.market, SEL.marketId), one = 10n ** BigInt(cDec);
        const [unitV, totC, engCaps] = await Promise.all([read(m.market, data(SEL.valueUsd, one)), read(m.market, SEL.totalCollateral), rpc('eth_call', [{ to: DEPLOYMENTS.riskEngine, data: data(SEL.caps, mid) }, 'latest'])]);
        P.oraclePrice = toNum(unitV, usdcDec);
        const vColl = coll * unitV / one, engCap = BigInt('0x' + engCaps.slice(2, 66));
        const capUsd = engCap < cCap ? engCap : cCap, usedUsd = totC * unitV / one;
        P.collRoomUsd = capUsd > usedUsd ? toNum(capUsd - usedUsd, usdcDec) : 0;
        P.supplyRoom = sCap > ta ? toNum(sCap - ta, usdcDec) : 0;
        if (coll > 0n) {
          const q = await rpc('eth_call', [{ to: DEPLOYMENTS.riskEngine, data: data(SEL.quote, mid, vColl) }, 'latest']);
          const ltvBps = BigInt('0x' + q.slice(2 + 64 * 6, 2 + 64 * 7));
          P.maxBorrowChain = Math.max(0, toNum(vColl * ltvBps / 10000n, usdcDec) * 0.995 - P.debt);
        } else P.maxBorrowChain = 0;
      } catch { /* keep the client estimate */ }
    }
    chain.positions = positions; chain.err = ''; chain.at = Date.now();
  } catch (e) { chain.err = e.message || 'Could not read Elysium'; }
  return chain;
}

async function wallet() {
  // Rehearsal: the local Anvil node signs for its own unlocked test accounts.
  if (REHEARSAL) return { request: ({ method, params }) => rpc(method, params) };
  const eth = window.ethereum; if (!eth) throw new Error('No browser wallet found');
  const id = await eth.request({ method: 'eth_chainId' });
  if (parseInt(id, 16) !== ELYSIUM.chainId) await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: ELYSIUM.hex }] });
  return eth;
}
async function sendTx(eth, from, to, d, value = 0n) {
  const tx = { from, to, data: d };
  if (value > 0n) tx.value = '0x' + value.toString(16);
  // Estimate gas up front (+30%): without it a local Anvil fork defaults to the block gas limit and reports
  // "insufficient funds for gas". Browser wallets estimate on their own, so this only matters in the rehearsal.
  if (REHEARSAL) { const g = BigInt(await eth.request({ method: 'eth_estimateGas', params: [tx] })); tx.gas = '0x' + (g * 13n / 10n).toString(16); }
  const hash = await eth.request({ method: 'eth_sendTransaction', params: [tx] });
  for (let i = 0; i < 120; i++) {                       // up to ~2 minutes
    const r = await eth.request({ method: 'eth_getTransactionReceipt', params: [hash] });
    if (r) {
      if (r.status !== '0x1') {   // replay the call at that block to recover the revert reason
        let why = '';
        try { await rpc('eth_call', [{ from, to, data: d, ...(tx.value ? { value: tx.value } : {}) }, r.blockNumber]); } catch (e) { why = explain(e); }
        throw new Error(`${why && !/^0x/.test(why) ? why + ' ' : ''}The transaction was mined but reverted, so nothing changed: ${hash}`);
      }
      return hash;
    }
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error(`Still pending after 2 minutes. Do not send it again: check it on the explorer first (${hash}).`);
}
async function ensureAllowance(eth, from, token, spender, amount, onStep) {
  const have = await read(token, data(SEL.allowance, from, spender));
  if (have >= amount) return;
  onStep?.('Approve in your wallet…');
  await sendTx(eth, from, token, data(SEL.approve, spender, amount));
}

// WHYPE is WETH9-style: deposit() wraps the HYPE sent with the call 1:1, withdraw(wad) unwraps it.
const WHYPE_DEPOSIT = '0xd0e30db0', WHYPE_WITHDRAW = '0x2e1a7d4d';
const GAS_RESERVE_HYPE = 0.01;   // left unwrapped so the wallet can still pay gas

// kind: wrap | unwrap | supply | withdrawSupply | deposit | borrow | repay | withdraw
async function act(kind, coin, amountStr, onStep) {
  if (kind === 'repayAll') return repayAll(coin, onStep);
  amountStr = normAmount(amountStr); if (amountStr == null) throw new Error(COMMA_MSG);
  if (!/^\d*\.?\d+$|^\d+\.$/.test(amountStr) || !(Number(amountStr) > 0)) throw new Error('Enter an amount above 0.');
  if (kind === 'wrap' || kind === 'unwrap') {
    const from = chain.account; if (!from) throw new Error('Connect a wallet first');
    const eth = await wallet(); const a = parseUnits(amountStr, 18);
    let hash;
    if (kind === 'wrap') {
      const bal = BigInt(await rpc('eth_getBalance', [from, 'latest']));
      const reserve = parseUnits(String(GAS_RESERVE_HYPE), 18);
      if (a + reserve > bal) throw new Error(`Keep at least ${GAS_RESERVE_HYPE} HYPE unwrapped for gas`);
      onStep?.('Confirm wrap in your wallet…'); hash = await sendTx(eth, from, ELYSIUM.WHYPE, WHYPE_DEPOSIT, a);
    } else {
      const bal = await read(ELYSIUM.WHYPE, data(SEL.balanceOf, from));
      if (a > bal) throw new Error('Not enough WHYPE in your wallet');
      onStep?.('Confirm unwrap in your wallet…'); hash = await sendTx(eth, from, ELYSIUM.WHYPE, data(WHYPE_WITHDRAW, a));
    }
    await refresh(from); return hash;
  }
  const m = marketOf(coin); if (!m?.market) throw new Error(`The ${coin} market is not deployed`);
  const from = chain.account; if (!from) throw new Error('Connect a wallet first');
  const eth = await wallet();
  const usdcDec = await decimalsOf(ELYSIUM.USDC), cDec = await decimalsOf(m.collateral);
  const usdcAmt = () => parseUnits(amountStr, usdcDec), collAmt = () => parseUnits(amountStr, cDec);
  let hash;
  if (kind === 'supply') { const a = usdcAmt(); await ensureAllowance(eth, from, ELYSIUM.USDC, m.market, a, onStep); onStep?.('Confirm supply…'); hash = await sendTx(eth, from, m.market, data(SEL.supply, a)); }
  else if (kind === 'withdrawSupply') {
    const p = chain.positions[coin]; const a = usdcAmt();
    if (!p || !p.ta || !p.sharesRaw) throw new Error('This wallet has nothing supplied. Switch to the wallet you supplied from.');
    const mine = p.sharesRaw * p.ta / p.ts;                        // what this wallet's shares are worth now
    if (a > mine + mine / 100000n + 1n) throw new Error(`You can withdraw at most ${(Math.floor(Number(mine) / 10 ** (p.usdcDec - 2)) / 100).toFixed(2)} USDC.`);
    // withdraw() accrues interest first and pays sh * (totalAssets + 1) / (totalShares + 1e6), so the shares are priced
    // at the current totalAssets, never above the idle cash, with a small margin for interest accrued before the
    // transaction is mined (bounty report, 4 Dec: the max withdrawal used to revert Liquidity()).
    const [taNow, tsNow, cashNow] = await Promise.all([read(m.market, SEL.totalAssetsCurrent), read(m.market, SEL.totalShares), read(m.market, SEL.cash)]);
    if (a > cashNow) throw new Error(`Only ${(Number(cashNow) / 10 ** p.usdcDec).toFixed(2)} USDC is free to withdraw right now: the rest is lent out and comes back as borrowers repay.`);
    let sh = a * (tsNow + 1000000n) / (taNow + 1n);
    if (a * 1000n > cashNow * 995n) sh -= sh / 2000n + 1n;              // close to the cash limit: keep a 0.05% margin
    if (sh > p.sharesRaw) sh = p.sharesRaw;
    if (sh <= 0n) throw new Error('Amount too small to withdraw.');
    onStep?.('Confirm withdrawal…'); hash = await sendTx(eth, from, m.market, data(SEL.withdraw, sh));
  }
  else if (kind === 'deposit') { const a = collAmt(); await ensureAllowance(eth, from, m.collateral, m.market, a, onStep); onStep?.('Confirm deposit…'); hash = await sendTx(eth, from, m.market, data(SEL.deposit, a)); }
  else if (kind === 'borrow') { onStep?.('Confirm borrow…'); hash = await sendTx(eth, from, m.market, data(SEL.borrow, usdcAmt())); }
  else if (kind === 'repay') { const a = usdcAmt(); await ensureAllowance(eth, from, ELYSIUM.USDC, m.market, a, onStep); onStep?.('Confirm repay…'); hash = await sendTx(eth, from, m.market, data(SEL.repay, a)); }
  else if (kind === 'withdraw') { onStep?.('Confirm withdrawal…'); hash = await sendTx(eth, from, m.market, data(SEL.withdrawCollateral, collAmt())); }
  else throw new Error('Unknown action');
  await refresh(from);
  return hash;
}

// Repay the whole loan, interest included: repay(max) makes the market take exactly the debt at execution time,
// so no interest dust is left behind (bounty report, RoadtoRich). The approval covers a little extra interest.
async function repayAll(coin, onStep) {
  const m = marketOf(coin); if (!m?.market) throw new Error(`The ${coin} market is not deployed`);
  const from = chain.account; if (!from) throw new Error('Connect a wallet first');
  const eth = await wallet();
  const debt = await read(m.market, data(SEL.currentDebt, from));
  if (debt === 0n) throw new Error('You have no loan to repay.');
  const cover = debt + debt / 1000n + 10n;
  const bal = await read(ELYSIUM.USDC, data(SEL.balanceOf, from));
  if (bal < cover) throw new Error(`You need about ${(Number(cover) / 1e6).toFixed(2)} USDC in your wallet to repay everything.`);
  await ensureAllowance(eth, from, ELYSIUM.USDC, m.market, cover, onStep);
  onStep?.('Confirm repay…');
  const hash = await sendTx(eth, from, m.market, data(SEL.repay, (1n << 256n) - 1n));
  await refresh(from); return hash;
}

export { marketOf, anyMarket, parseUnits, toNum, explain, chain, refresh, GAS_RESERVE_HYPE, act, normAmount, COMMA_MSG };
