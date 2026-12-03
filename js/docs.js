// Docs page, roadmap, contract registry, on-chain oracle history and site footer.
// History is read from ReportPosted events of the live KeeperDepthSource over Elysium's public RPC — nothing is stored elsewhere.
import { firstBlock } from './rpcfast.js';
import { ELYSIUM, LIVE_ORACLE, RISK, DEPLOYMENTS } from './config.js';
import { esc, px, short, ago } from './fmt.js';

// Public links. GITHUB stays null until the repository exists; nothing links to it before then.
export const LINKS = { x: 'https://x.com/useisobath', github: 'https://github.com/isobath09-stack/isobath', site: 'https://useisobath.xyz' };
// the one official $ISOB token, launched on Montra (Elysium)
export const ISOB = {
  address: '0xADaab8e4C0048D230Dd67C9db920f23c7BF8EB43',
  montra: 'https://montramarkets.xyz',
  chart: 'https://dexscreener.com/elysium/0xe4ede7726d4a0c3e5ccbd3e7350e0e7144345487dfc5db4f62a7b6a85a105d9a',
  burnTx: '0xd9482ee4f06be93b10cc8f56e93ba352f0d5a03866746f6b405cbddec197f7de',
  burned: '40,786,204',
};

const TOPIC_REPORT = '0x300f120d3b2360c9ee6a6ee00cf69fe29034bc15821cce848740ef73b0892f64'; // keccak("ReportPosted(bytes32,address,uint64,uint128)")
const addrLink = a => `<a class="n" href="${ELYSIUM.explorer}/address/${a}" target="_blank" rel="noopener" title="${a}">${short(a)}</a>`;

/* ---------- contract registry ---------- */
export function contractsTable() {
  const rows = [];
  if (LIVE_ORACLE) rows.push(['Depth oracle (KeeperDepthSource)', LIVE_ORACLE.source, '<span class="tag live">live</span> <span class="tag live">verified</span>', 'Stores keeper-signed HYPE price + bid depth reports; any contract reads them with latest(bytes32).']);
  const E = DEPLOYMENTS.riskEngine, M = DEPLOYMENTS.markets?.HYPE?.market;
  rows.push(['Risk engine v4 (IsobathRiskEngine)', E, E ? '<span class="tag live">live</span> <span class="tag live">verified</span>' : '<span class="tag next">not deployed</span>', 'Computes size-aware LTV, liquidation threshold (never below 50%) and caps from the oracle report.']);
  rows.push(['HYPE market v12 (IsobathMarket)', M, M ? '<span class="tag live">live</span> <span class="tag live">verified</span>' : '<span class="tag next">not deployed</span>', M ? "Isolated WHYPE/USDC lending, open to everyone. Collateral is limited only by live order-book depth." : 'Isolated WHYPE/USDC lending. Opens only after the internal security review is published.']);
  rows.push(['Retired v11 market and engine v3', null, '<span class="tag next">retired</span>', 'Market <span class="n">0x2dd1…2542</span> on engine <span class="n">0xD496…ABf4</span>, replaced by v12 on engine v4 on 3 Dec. Closed to new money; only the founder supplied.']);
  rows.push(['Retired v10 market and engine v2', null, '<span class="tag next">retired</span>', 'Market <span class="n">0xD2aD…c079</span> on engine <span class="n">0x2d1a…F2FC</span>, replaced by v11 on engine v3 on 3 Dec. Closed to new money; it was empty.']);
  rows.push(['Retired v9 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0xB9A2…3058</span>, replaced by v10 after the bug-bounty reports of 3 Dec. Closed to new money; it was empty.']);
  rows.push(['Retired v8 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0xF5E0…48d1</span>, replaced by v9 after the B-10 bug-bounty fix. Closed to new money; withdraw stays open.']);
  rows.push(['Retired v7 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0xCD82…d80f</span>, replaced by v8 after the B-08/B-09 bug-bounty fixes. Closed to new money; emptied.']);
  rows.push(['Retired v6 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0x0428…bD83</span>, replaced by v7 after the B-07 bug-bounty fix. Closed to new money; emptied.']);
  rows.push(['Retired v5 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0x2A17…19b2</span>, replaced by v6 after the B-06 bug-bounty fix. Closed to new money; emptied.']);
  rows.push(['Retired v4 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0x941f…0170</span>, replaced by v5 after the B-05 bug-bounty fix. Closed to new money; emptied.']);
  rows.push(['Retired v3 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0x1Fa0…dca1</span>, replaced by v4 after the B-01..B-04 bug-bounty fixes. Closed to new money; emptied.']);
  rows.push(['Retired v2 market', null, '<span class="tag next">retired</span>', 'Market <span class="n">0x750F…A97F</span>, replaced by v3 after the F-01/F-02 bug-bounty fix. Closed to new money; emptied.']);
  rows.push(['Retired v1 engine and market', null, '<span class="tag next">retired</span>', 'First beta deployment (engine <span class="n">0x4A3c…d7c9</span>, market <span class="n">0xc9d1…9E53</span>), replaced after internal security review round 1. Emptied: no funds left.']);
  rows.push(['Precompile adapter (PrecompileDepthSource)', null, '<span class="tag next">waiting on Elysium</span>', "Reads HyperCore depth directly once Elysium's read precompile is public."]);
  return `<div class="scroll"><table><thead><tr><th>Contract</th><th>Address on Elysium (${ELYSIUM.chainId})</th><th>Status</th><th>Role</th></tr></thead><tbody>
    ${rows.map(([n, a, s, d]) => `<tr><td><b>${n}</b></td><td style="font-size:12.5px;white-space:nowrap">${a ? addrLink(a) : '<span class="faint">—</span>'}</td><td><span style="display:inline-flex;flex-wrap:wrap;gap:4px">${s}</span></td><td class="sub" style="font-size:13.5px;min-width:22ch">${d}</td></tr>`).join('')}
    </tbody></table></div>
    <p class="note">Source code: ${LINKS.github ? `<a href="${LINKS.github}" target="_blank" rel="noopener">${LINKS.github.replace('https://', '')}</a>` : 'publishing to GitHub'} · Solidity 0.8.24 · 51/51 Foundry tests passing · internal security review and public bug bounty.</p>`;
}

/* ---------- oracle history from events ---------- */
const H = { rows: null, err: '', busy: false, at: 0 };
async function rpc(method, params) {
  const r = await fetch(ELYSIUM.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
const deployBlock = firstBlock;   // batched search, cached per browser (rpcfast.js)
async function logs(addr, from, to) {
  try { return await rpc('eth_getLogs', [{ address: addr, topics: [TOPIC_REPORT], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }]); }
  catch (e) { if (to - from < 1000) throw e; const m = Math.floor((from + to) / 2); return [...await logs(addr, from, m), ...await logs(addr, m + 1, to)]; }
}
export async function loadHistory() {
  if (!LIVE_ORACLE || H.busy || Date.now() - H.at < 60000) return H;
  H.busy = true;
  try {
    const latest = parseInt(await rpc('eth_blockNumber', []), 16);
    const from = await deployBlock(LIVE_ORACLE.source, latest);
    const L = await logs(LIVE_ORACLE.source, from, latest);
    H.rows = L.map(l => ({ ts: Number(BigInt('0x' + l.data.slice(2, 66))), price: Number(BigInt('0x' + l.data.slice(66, 130))) / 1e8, tx: l.transactionHash, keeper: '0x' + l.topics[2].slice(26) }))
      .sort((a, b) => a.ts - b.ts);
    H.err = ''; H.at = Date.now();
  } catch (e) { H.err = e.message || 'Could not read the oracle history'; }
  H.busy = false; return H;
}
function spark(rows) {
  const w = 1000, h = 220, p = 28;
  if (rows.length < 2) return '';
  const t0 = rows[0].ts, t1 = rows.at(-1).ts || t0 + 1, ps = rows.map(r => r.price), lo = Math.min(...ps), hi = Math.max(...ps), pad = (hi - lo || hi * 0.01) * 0.15;
  const X = t => p + (w - 2 * p) * (t - t0) / Math.max(1, t1 - t0), Y = v => h - p - (h - 2 * p) * (v - lo + pad) / (hi - lo + 2 * pad);
  const d = rows.map((r, i) => `${i ? 'L' : 'M'}${X(r.ts).toFixed(1)},${Y(r.price).toFixed(1)}`).join('');
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block" role="img" aria-label="HYPE price reports written on-chain">
    <line x1="${p}" x2="${w - p}" y1="${Y(hi)}" y2="${Y(hi)}" stroke="var(--rule)" stroke-dasharray="3 4"/><line x1="${p}" x2="${w - p}" y1="${Y(lo)}" y2="${Y(lo)}" stroke="var(--rule)" stroke-dasharray="3 4"/>
    <text x="${w - p}" y="${Y(hi) - 6}" text-anchor="end" font-size="12" fill="var(--sub)" font-family="var(--mono)">${px(hi)}</text><text x="${w - p}" y="${Y(lo) + 16}" text-anchor="end" font-size="12" fill="var(--sub)" font-family="var(--mono)">${px(lo)}</text>
    <path d="${d}" fill="none" stroke="var(--bid)" stroke-width="2"/>${rows.map(r => `<circle cx="${X(r.ts).toFixed(1)}" cy="${Y(r.price).toFixed(1)}" r="3" fill="var(--bid)"/>`).join('')}</svg>`;
}
export function historyBlock() {
  if (!LIVE_ORACLE) return '';
  const rows = H.rows;
  const body = H.err && !rows ? `<p class="faint">${esc(H.err)}</p>` : !rows ? '<p class="faint">Reading reports from Elysium…</p>' : !rows.length ? '<p class="faint">No reports yet.</p>'
    : `${spark(rows)}<div class="scroll" style="margin-top:14px"><table><thead><tr><th>Written on-chain</th><th class="num">HYPE price</th><th>Transaction</th></tr></thead><tbody>
      ${rows.slice(-12).reverse().map(r => `<tr><td>${new Date(r.ts * 1000).toLocaleString()} <span class="faint">(${ago(r.ts * 1000)} ago)</span></td><td class="num">${px(r.price)}</td><td><a class="n" href="${ELYSIUM.explorer}/tx/${r.tx}" target="_blank" rel="noopener">${short(r.tx)}</a></td></tr>`).join('')}
      </tbody></table></div><p class="note">${rows.length} reports since deployment, read from the oracle's <span class="n">ReportPosted</span> events. The keeper posts when HYPE moves more than 0.5% or after 5 minutes; gaps mean the keeper was offline.</p>`;
  return `<div class="panel" style="margin-top:22px"><header><h3>On-chain history · HYPE</h3><a class="n faint" style="font-size:12px" href="${ELYSIUM.explorer}/address/${LIVE_ORACLE.source}" target="_blank" rel="noopener">${short(LIVE_ORACLE.source)}</a></header><div class="body" id="hist">${body}</div></div>`;
}

/* ---------- docs page ---------- */
const sec = (id, title, html) => `<section id="d-${id}" class="doc-sec"><h2>${title}</h2>${html}</section>`;
export function docsView() {
  const r = RISK;
  const toc = [['what', 'What Isobath is'], ['start', 'Get started'], ['faq', 'Help and FAQ'], ['ltv', 'How the LTV is computed'], ['liq', 'Liquidations'], ['oracle', 'The depth oracle'], ['arch', 'Architecture'], ['risks', 'Risks'], ['contracts', 'Contracts'], ['token', '$ISOB token'], ['bounty', 'Bug bounty'], ['roadmap', 'Roadmap'], ['terms', 'Terms']];
  return `<div class="wrap docs"><div class="doc-grid">
    <nav class="doc-toc" aria-label="Contents">${toc.map(([k, t]) => `<a href="#docs-${k}">${t}</a>`).join('')}</nav>
    <article>
      <div class="kicker">Documentation · v0.1</div><h1 style="font-size:clamp(34px,4vw,54px);max-width:20ch">How Isobath prices risk.</h1>
      <p class="lede" style="max-width:62ch">A lending market is only as safe as its liquidations. Isobath sizes every loan limit from how much of the collateral the order book can actually absorb, and publishes that measurement on-chain.</p>
      ${sec('what', 'What Isobath is', `<p>Isobath is a depth-aware credit protocol for Elysium, Kinetiq's Layer 2 for Hyperliquid. It has three parts:</p>
        <ul><li><b>A depth oracle</b>, live on Elysium, that stores HYPE's price together with the bid depth of Hyperliquid's order book at six distances from mid.</li>
        <li><b>A risk engine</b> that turns those numbers into a loan-to-value (LTV), a liquidation threshold, deposit and borrow caps, and a maximum liquidation size.</li>
        <li><b>Isolated lending markets</b> (one collateral against USDC each) that enforce those limits. One HYPE market is <b>open to everyone</b>. How much collateral it accepts is set live by order-book depth.</li></ul>`)}
      ${sec('start', 'Get started', `<figure class="howvid" style="margin:0 0 22px"><video controls playsinline preload="none" poster="media/how-to-borrow.jpg" src="media/how-to-borrow.mp4" aria-label="How to borrow on Isobath, one-minute step-by-step walkthrough without sound"></video><figcaption>The whole loan, step by step, in one minute.</figcaption></figure><p>Isobath runs on Elysium (chain 99901). You need a wallet such as Rabby with the Elysium network, and a little HYPE on Elysium for gas.</p>
        <ol class="steps">
          <li><b>Bring funds to Elysium.</b> Use the <a href="https://elysium.kinetiq.xyz/bridge" target="_blank" rel="noopener">official Elysium bridge</a> to move HYPE or USDC from HyperEVM. Keep about 0.01 HYPE unwrapped for gas.</li>
          <li><b>To borrow: wrap HYPE into WHYPE.</b> Open <a href="#m-HYPE">Markets → HYPE</a>, tab Borrow, and use <i>Wrap</i>. WHYPE is HYPE in token form, 1:1, and can be unwrapped any time from the Position tab.</li>
          <li><b>Deposit WHYPE, then borrow USDC.</b> The desk shows how much you can borrow, your health and your liquidation price. Repay and withdraw whenever you want.</li>
          <li><b>To lend: supply USDC.</b> Tab Lend USDC, then Supply. Borrowers pay interest on it; withdraw any time it isn't lent out.</li>
        </ol>
        <p class="note">Start with a small amount. Every action is a transaction you sign in your own wallet. USDC on Elysium is <span class="n">0xb47c…0b65</span>; WHYPE is <span class="n">0xba87…5e81</span>.</p>`)}
      ${sec('faq', 'Help and FAQ', `<p>Answers to the questions people ask most. Still stuck? Ask on X: <a href="${LINKS.x}" target="_blank" rel="noopener">@useisobath</a>.</p><details class="faq"><summary>Which wallet and network do I need?</summary><p>A wallet such as Rabby with the <b>Elysium</b> network (chain 99901). Connect it with <i>Connect wallet</i> at the top of the site. If the network is missing, the site asks your wallet to add it.</p></details><details class="faq"><summary>How do I get HYPE onto Elysium?</summary><p>Use the official bridge at <a href="https://elysium.kinetiq.xyz/bridge" target="_blank" rel="noopener">elysium.kinetiq.xyz/bridge</a> to move HYPE from HyperEVM. Type the address yourself and never use a bridge link someone sends you in a message. HYPE sent from an exchange or another app to the wrong network does not arrive on Elysium.</p></details><details class="faq"><summary>What is WHYPE and why do I need it?</summary><p>WHYPE is HYPE in token form, always 1:1. The lending market takes tokens as collateral, so you wrap HYPE first: <a href="#m-HYPE">Markets → HYPE</a>, tab Borrow, <i>Wrap</i>. You can unwrap it back to HYPE any time from the Position tab. The site keeps 0.01 HYPE unwrapped so you can still pay gas.</p></details><details class="faq"><summary>How much can I borrow?</summary><p>Up to 80% of your collateral's value at most, and less if your position is large compared with the order-book depth. The Borrow tab shows your exact limit before you sign. Start well below the limit: borrowing the maximum leaves no room for the price to move.</p></details><details class="faq"><summary>What is health, and when am I liquidated?</summary><p>Health compares your collateral (valued at the liquidation threshold) with your debt. Above <b>1.00</b> your position is safe. If HYPE falls or interest builds up and health drops below 1.00, anyone can liquidate it: they repay part of your debt and take that value of WHYPE plus a 5% bonus. Each liquidation takes only one chunk the market can absorb, so a position is unwound step by step, not all at once. The Position tab shows your health and liquidation price.</p></details><details class="faq"><summary>How do I stay safe?</summary><p>Borrow less than the maximum, watch the liquidation price on the Position tab, and repay part of the loan or add WHYPE if HYPE falls towards it. A health of 1.3 or more gives you a buffer.</p></details><details class="faq"><summary>How do I repay and get my HYPE back?</summary><p>Position tab: <i>Repay</i> the USDC you owe (keep a little extra for interest), then <i>Withdraw</i> your WHYPE, then <i>Unwrap</i> it to HYPE. Repaying always works, at any time.</p></details><details class="faq"><summary>What does borrowing cost?</summary><p>Interest depends on how much of the market is lent out: 2% a year when almost nothing is borrowed, about 10% when 80% is borrowed, and much higher above that so lenders can always withdraw. The current rate is on the Lend USDC tab and on <a href="#stats">Stats</a>. Gas on Elysium costs a few cents per transaction.</p></details><details class="faq"><summary>How do I lend USDC?</summary><p>Markets → HYPE, tab Lend USDC, then <i>Supply</i>. Borrowers pay you interest. You can withdraw whatever is not lent out at that moment.</p></details><details class="faq"><summary>Why did my transaction fail?</summary><p>The site shows the reason in plain words. The usual ones: the amount is above your borrow limit, the market is full, there is not enough USDC left to borrow, you have no HYPE left for gas, or the oracle has no fresh report. In that last case new loans and deposits wait until the keeper posts again; repaying and withdrawing USDC still work.</p></details><details class="faq"><summary>Is my money safe?</summary><p>Isobath is early-stage software. The contracts are open source, source-verified, internally reviewed and covered by a public bug bounty. Read the <a href="#docs-risks">Risks</a> section before depositing, and start with small amounts.</p></details><details class="faq"><summary>Which is the official $ISOB token?</summary><p>Only this contract on Elysium: <code>${ISOB.address}</code>. It trades on <a href="${ISOB.montra}" target="_blank" rel="noopener">Montra</a>. Any other token called ISOB, including the earlier Ascend token, is not supported. Always check the contract before buying.</p></details><details class="faq"><summary>Someone messaged me offering help. Is that Isobath?</summary><p>No. Isobath never messages you first and never asks for your seed phrase, private key or to sign something to "fix" your wallet. Ignore and block such messages.</p></details>`)}
      ${sec('ltv', 'How the LTV is computed', `<p>Most lending markets give every position on an asset the same LTV. Isobath's LTV depends on the <b>size</b> of the position, because a large position takes longer to sell without crashing the price.</p>
        <pre>chunk C       = κ · bid depth within (bonus / 2) of mid
n             = ceil(position / C)
unwind        = horizon + 60 · (n − 1) / refills  minutes
impact        = s(min(position, C)) + (n − 1) · ρ · s(C)
LT            = 1 − bonus − impact
buffer        = max(z · σ1m · √unwind, worst 7-day fall over an unwind-long window)
LTV           = min(max LTV, LT − buffer)
collateralCap = C · refills per hour · unwind hours</pre>
        <p>Current parameters: bonus ${r.bonusBps / 100}%, horizon ${r.horizonMin} min, z = ${r.z} (one-sided 99%), κ = ${r.kappa * 100}%, ${r.refillsPerHour} refills/hour, ${r.unwindHours} unwind hours, ρ = ${r.permanent}, max LTV ${r.maxLtv * 100}%.</p>
        <p><b>What this means in practice:</b> when the book thins, chunks shrink, unwinds lengthen and the LTV falls by itself, without a governance vote. Bigger positions receive lower LTVs than small ones. Deposit caps shrink with depth too. You can move every input in the stress lab on each market page.</p>`)}
      ${sec('liq', 'Liquidations', `<p>A position becomes liquidatable when its debt exceeds its collateral value × LT. A single liquidation call may repay at most <b>one chunk</b> (C), so each sale fits what the book can absorb. The liquidator receives the repaid amount plus the bonus (${r.bonusBps / 100}%) in collateral. Larger positions are unwound over several calls, which is exactly the unwind time the buffer above pays for.</p>`)}
      ${sec('oracle', 'The depth oracle', `<p>Each report contains: the HYPE reference price (8 decimals), σ of 1-minute returns, the worst observed fall per hour over the last 7 days, and resting bid notional within 10, 25, 50, 100, 200 and 500 bps of mid. For HYPE, bid depth also includes the deepest WHYPE/USDC pool on Elysium (in-range estimate).</p>
        <ul><li>Reports are signed (EIP-712) by an allow-listed keeper and checked on-chain: unknown signers, stale timestamps and price jumps above 20% in one step are rejected.</li>
        <li>A report is valid for 15 minutes; reads revert after that, so consumers can never use stale data silently.</li>
        <li>The keeper posts when the price moves more than 0.5% from the last report, and at least every 5 minutes while it is running.</li>
        <li>Reading costs one <span class="n">view</span> call: <span class="n">latest(keccak256("HYPE"))</span>.</li></ul>
        <p>When Elysium's HyperCore read precompile is public, a second adapter reads depth directly from HyperCore and the keeper is no longer needed. The risk engine does not change.</p>`)}
      ${sec('arch', 'Architecture', `<div class="diagram">
        <div><b>1 · Data</b>Hyperliquid order book (public API) and Elysium Uniswap v3 pools; later the HyperCore read precompile.</div>
        <div><b>2 · Oracle</b><span class="n">IDepthSource</span>: KeeperDepthSource (live) → PrecompileDepthSource (later), same report format.</div>
        <div><b>3 · Risk engine</b><span class="n">IsobathRiskEngine</span>: LTV, LT, caps and chunk size from the report and governance parameters.</div>
        <div><b>4 · Markets</b><span class="n">IsobathMarket</span>: isolated collateral/USDC, caps at deposit and borrow, one-chunk liquidations.</div></div>
        <p class="note">The website is static and reads everything live in your browser: Hyperliquid's public API and Elysium's public RPC. It has no backend and collects no data.</p>`)}
      ${sec('risks', 'Risks', `<div class="risk-box"><ul>
        <li><b>No external audit.</b> The contracts are reviewed internally (tests, line-by-line review, automated analysis), not by an outside audit firm. Internal review can miss bugs. That is why lending opened with low caps, and why a bug bounty is running.</li>
        <li><b>Keeper trust and liveness.</b> Today one keeper, running on a server, signs reports. If it is offline, the oracle goes stale after 15 minutes and dependent contracts stop. If its key were compromised it could post wrong (but rate-limited) prices.</li>
        <li><b>Depth can vanish.</b> Order books can thin out faster than reports update. The buffer and the 7-day tail measure reduce, but do not remove, this risk.</li>
        <li><b>Model risk.</b> Refill rate, κ and ρ are assumptions calibrated from observed data, not guarantees.</li>
        <li><b>No atomicity with HyperCore.</b> Elysium and HyperCore are separate systems; nothing here executes on both in one transaction.</li>
        <li><b>Early-stage chain.</b> Elysium launched in November 2026; its infrastructure and tooling are young.</li></ul>
        <p>Isobath is an early-stage protocol built by an anonymous founder. Nothing on this site is financial advice. Never deposit funds you cannot afford to lose.</p></div>`)}
      ${sec('contracts', 'Contracts', contractsTable())}
      ${sec('token', '$ISOB token', isobHtml())}
      ${sec('bounty', 'Bug bounty', `<p>Found a bug? Report it privately through <a href="${LINKS.github}/security/advisories/new" target="_blank" rel="noopener">GitHub's vulnerability reporting</a>. You can stay anonymous. A working proof of concept as a Foundry test is required for a paid rating.</p>
        <div class="scroll"><table><thead><tr><th>Severity</th><th>Example</th><th class="num">Reward</th></tr></thead><tbody>
          <tr><td><b>Critical</b></td><td class="sub">Theft or permanent freezing of funds; liquidating a healthy position</td><td class="num">up to 200 USDC</td></tr>
          <tr><td><b>Medium</b></td><td class="sub">Temporary freezing of funds; value shifted between users; a bypassable check</td><td class="num">up to 50 USDC</td></tr>
          <tr><td><b>Low</b></td><td class="sub">Incorrect behaviour with no funds at risk</td><td class="num">credit</td></tr></tbody></table></div>
        <p class="note">Program budget 300 USDC. In scope: market v12, risk engine v4 and the oracle (addresses above). Known issues from the security review, admin-key attacks and the website are out of scope. Full rules: <a href="${LINKS.github}/blob/main/SECURITY.md" target="_blank" rel="noopener">SECURITY.md</a>.</p>`)}
      ${sec('roadmap', 'Roadmap', `<ol class="roadmap">
        <li class="done"><b>Live risk analytics</b> — depth, LTV, caps and stress lab from real Hyperliquid data.</li>
        <li class="done"><b>Contracts written and tested</b> — oracle, risk engine and market; 24/24 tests; full rehearsal on a fork of Elysium.</li>
        <li class="done"><b>Depth oracle live on Elysium</b> — keeper-signed HYPE reports on-chain.</li>
        <li class="done"><b>Open source and verified</b> — code public on GitHub, every contract source-verified on the Elysium explorer.</li>
        <li class="done"><b>Always-on keeper</b> — keeper runs on a server around the clock; the oracle no longer depends on anyone's laptop.</li>
        <li class="done"><b>Private beta live</b> — engine and HYPE market deployed and verified; first on-chain loan with the founder's own funds, hard caps of 50 USDC and $100 collateral.</li>
        <li class="done"><b>Internal security review</b> — line-by-line self-review, Slither analysis and attack tests; 6 issues fixed, report on GitHub; fixed contracts redeployed; public bug bounty live.</li>
        <li class="done"><b>Public launch</b> — deposits open to everyone, with launch caps of 200 USDC supplied and $300 of collateral.</li>
        <li class="now"><b>Raise caps gradually</b> — higher limits as the market runs without incidents and the bug bounty finds nothing.</li>
        <li><b>HyperCore precompile</b> — switch the oracle to direct reads, retire the keeper.</li></ol>`)}
      ${sec('terms', 'Terms', `<p class="sub">This website is an informational interface to open-source smart contracts and public market data. It is provided as is, without warranties. It is not an offer of financial services, investment advice or a solicitation in any jurisdiction. You are responsible for complying with the laws that apply to you. Smart contracts can contain bugs that cause total loss of funds.</p>`)}
    </article></div></div>`;
}

/* ---------- $ISOB ---------- */
function isobHtml() {
  const tx = `${ELYSIUM.explorer}/tx/${ISOB.burnTx}`, tok = `${ELYSIUM.explorer}/token/${ISOB.address}`;
  return `<p>$ISOB is the official token of Isobath. It launched on Montra, on Elysium. This is the only official contract:</p>
  <div class="isob-ca"><code>${ISOB.address}</code><button class="btn" data-copy="isob">Copy</button></div>
  <div class="scroll"><table><tbody>
   <tr><td>Supply</td><td>1,000,000,000 ISOB</td></tr>
   <tr><td>Dev supply</td><td>${ISOB.burned} ISOB (4.08%) burned · <a href="${tx}" target="_blank" rel="noopener">burn transaction</a></td></tr>
   <tr><td>Liquidity</td><td>One Montra pool, launch liquidity locked for good</td></tr>
   <tr><td>Contract</td><td>Plain ERC-20 created by Montra: no owner, no mint, no tax · <a href="${tok}" target="_blank" rel="noopener">explorer</a></td></tr>
  </tbody></table></div>
  <p><a class="btn solid" href="${ISOB.montra}" target="_blank" rel="noopener">Trade on Montra</a> <a class="btn" href="${ISOB.chart}" target="_blank" rel="noopener">Chart on DEX Screener</a></p>
  <p class="note">The lending protocol works without the token. Any other token called ISOB, including the earlier Ascend token, is not supported. Buying a token is your own decision and can lose all its value.</p>`;
}

/* ---------- footer ---------- */
export function footerHtml() {
  const a = (href, t) => `<a href="${href}"${href.startsWith('http') ? ' target="_blank" rel="noopener"' : ''}>${t}</a>`;
  return `<div class="foot-links">${a('#docs-start', 'How it works')}${a('#docs-faq', 'Help')}${a('#docs-risks', 'Risks')}${a('#oracle', 'Oracle')}${a('#protocol', 'Protocol')}${a('#docs', 'Docs')}${a('#docs-roadmap', 'Roadmap')}${a('#docs-contracts', 'Contracts')}${a('#docs-token', '$ISOB')}${LIVE_ORACLE ? a(`${ELYSIUM.explorer}/address/${LIVE_ORACLE.source}`, 'Oracle on explorer') : ''}${LINKS.github ? a(LINKS.github, 'GitHub') : ''}${a(LINKS.x, 'X')}${a('#docs-terms', 'Terms')}</div>
    <span>Live data from Hyperliquid's public API and Elysium (chain ${ELYSIUM.chainId}). Nothing is simulated.</span>
    <span><b>Low-cap launch.</b> Not financial advice.</span>`;
}
