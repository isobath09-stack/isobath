// Isobath liquidation alerts — Telegram bot (7 Dec 2026, idea from Born in the community).
// READ-ONLY: it reads healthBps() of public Isobath markets on Elysium. No wallet key, no transactions.
// Users start the bot themselves (bots cannot message first) and send /watch 0xTheirWallet.
// Alerts: health below WARN (1.30) and below URGENT (1.10), once per level, re-armed after it recovers above REARM (1.40).
// Also (7 Dec): /stats with live numbers read from Elysium, and automatic posts in the official group for every move of
// team money (pool deposits/withdrawals, audit fund, rewards wallet, ISOB payouts, buys and burns), each with its tx.
// Env: TG_BOT_TOKEN (from @BotFather, secret, set only in Railway Variables). Optional: RPC, DATA_DIR, EVERY_MS, GROUP.
// Run: node alerts/bot.mjs
import fs from 'node:fs';
import path from 'node:path';

const env = process.env;
const TOKEN = (env.TG_BOT_TOKEN || '').trim();
if (!/^\d+:[\w-]{30,}$/.test(TOKEN)) { console.error('Set TG_BOT_TOKEN to the bot token from @BotFather.'); process.exit(1); }
const RPC = env.RPC || 'https://rpc.elysium.kinetiq.xyz';
const DATA_DIR = env.DATA_DIR || './data';
const EVERY_MS = Number(env.EVERY_MS || 60000);
const WARN = 1.30, URGENT = 1.10, REARM = 1.40;
const MAX_PER_CHAT = 5, MAX_CHATS = 5000;
const SITE = 'useisobath.xyz';
// Markets with open loans. healthBps(address) returns uint max when there is no debt.
const MARKETS = [
  { name: 'HYPE', addr: '0x8117e48975EDc3a2cA72dfC8B176BdE4D7Af8d12', page: `${SITE}/#borrow` },
  { name: 'kHYPE', addr: '0x6e531436699F910492dd5fB7d490041B42DCc00A', page: `${SITE}/#khype` },
  { name: 'KNTQ', addr: '0x0DE5E7a07D903D6DfE1eFb73E740117c06493Ba7', page: `${SITE}/#kntq` },
  { name: 'HYPE (v12)', addr: '0x794e468D4685Cf97c87a6D28F8b3DE17ac11A525', page: `${SITE}/#borrow` },
];
const SEL_HEALTH = '0x97b09b28';
const GROUP = env.GROUP || '@isobath_official';          // the only group the bot answers in and posts to
const EXPLORER = 'https://elysium.kinetiq.xyz/explorer';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', ISOB = '0xadaab8e4c0048d230dd67c9db920f23c7bf8eb43';
const MONTRA = '0x063f7cc5339f92a5fd7baf3d22233044fda1f327';   // creator fees are paid in MONTRA
const WALLETS = {                                         // public team wallets (also listed on the site)
  dev: '0x2c21fd672225925fa9d12351de512b9415568d74',
  rewards: '0x6a099c9b7d5655d99da1856dffd1240746632225',
  audit: '0x597256e9e4672a12dbe775465660ac75e65ff91d',
};
const STATS_MARKETS = MARKETS.filter(m => m.name !== 'HYPE (v12)');
const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN_IN = { [USDC]: 1, [ISOB]: 10000, [MONTRA]: 100 };   // ≈ $1 or more
const MAX_POSTS = 10;   // per cycle: a burst can never flood the group or hold the feed back
const BURN = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead']);
const MAXU = (1n << 256n) - 1n;
// Keeper watch (10 Dec, bounty report GHSA-6wgh): the oracle report of each market is read straight from storage
// (KeeperDepthSource, mapping slot 2 -> keccak256(marketId . 2); low 64 bits = report timestamp). If a keeper has not
// posted for KEEPER_SILENT_S, every chat that sent /keepers gets one message, and one more when it posts again.
const ORACLE = '0x6fa690FAff6901CD047BACA961ccf81423a0895f';
const KEEPERS = [
  { name: 'HYPE', slot: '0xe354be7144cad4c3ed0ea1df7d5761de8dfb98901a582e874eeabbd3e7aecb79' },
  { name: 'kHYPE', slot: '0x7305bc7a7ad59c710f7bf2c19cf0699754f21df45e36d9cdfc1b944ccbe3d005' },
  { name: 'KNTQ', slot: '0x55dc4105c017541335779b8d38a0bee1f22ffb673f689b3cb85d62dffc57bf6e' },
];
const KEEPER_SILENT_S = Number(env.KEEPER_SILENT_S || 600);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = a => a.slice(0, 6) + '…' + a.slice(-4);

/* ---------- storage: { chats: { [chatId]: { wallets: { [addr]: { [market]: 'ok'|'warn'|'urgent' } } } } } ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
const FILE = path.join(DATA_DIR, 'alerts.json');
let DB = { chats: {}, offset: 0, keeperChats: [], keeperDown: {} };
try { DB = JSON.parse(fs.readFileSync(FILE, 'utf8')); DB.chats ||= {}; DB.offset ||= 0; DB.keeperChats ||= []; DB.keeperDown ||= {}; } catch { log('no saved subscriptions yet, starting fresh'); }
let dirty = false;
function save() { if (!dirty) return; const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(DB)); fs.renameSync(tmp, FILE); dirty = false; }

/* ---------- Telegram ---------- */
async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}), signal: AbortSignal.timeout(method === 'getUpdates' ? 40000 : 15000) });
  const j = await r.json(); if (!j.ok) throw new Error(`${method}: ${j.description || r.status}`); return j.result;
}
const send = (chat, text) => tg('sendMessage', { chat_id: chat, text, disable_web_page_preview: true }).catch(e => {
  log('send failed', chat, e.message);
  if (/blocked|deactivated|chat not found/i.test(e.message)) { delete DB.chats[chat]; dirty = true; }   // user stopped the bot
});

const HELP = `Isobath liquidation alerts 🌊
I watch your loan health on Isobath and message you if it gets close to liquidation.

/watch 0xYourWallet  start watching a wallet
/stop 0xYourWallet  stop watching it
/stop  stop everything
/status  your wallets and their health now
/stats  Isobath live numbers
/keepers  price keepers status (send it again to turn the alerts on or off)

I only read public data. I never ask for keys, seed phrases or signatures, and I never send links to "fix" or "claim" anything. Admins never DM first.`;

async function onMessage(m) {
  const chat = String(m.chat?.id || ''); if (!chat) return;
  const text = String(m.text || '').trim(), [cmd0, arg] = text.split(/\s+/), cmd = cmd0.toLowerCase().replace(/@\w+$/, '');
  if (m.chat.type !== 'private') {                                   // in groups: only /stats, only in the official group
    if (cmd === '/stats' && '@' + String(m.chat.username || '').toLowerCase() === GROUP.toLowerCase()) return statsReply(chat);
    return;
  }
  if (cmd === '/stats') return statsReply(chat);
  if (cmd === '/keepers') {
    const on = DB.keeperChats.includes(chat);
    DB.keeperChats = on ? DB.keeperChats.filter(c => c !== chat) : [...DB.keeperChats, chat].slice(-50); dirty = true; save();
    const st = await keeperAges().catch(() => null);
    const now = st ? KEEPERS.map(k => `• ${k.name}: ${st[k.name] == null ? 'no report' : 'last price ' + ago(st[k.name])}`).join('\n') : 'Could not read Elysium right now.';
    return send(chat, `${on ? 'Keeper alerts off.' : `Keeper alerts on ✅ I'll message you if a keeper stops posting for ${Math.round(KEEPER_SILENT_S / 60)} minutes.`}\n${now}`);
  }
  const C = DB.chats[chat];
  if (cmd === '/start' || cmd === '/help') return send(chat, HELP);
  if (cmd === '/watch') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(arg || '')) return send(chat, 'Send it like this: /watch 0x… (your full wallet address on Elysium).');
    const a = arg.toLowerCase();
    if (!C && Object.keys(DB.chats).length >= MAX_CHATS) return send(chat, 'The bot is full right now. Try again later.');
    const c = DB.chats[chat] ||= { wallets: {} };
    if (!c.wallets[a] && Object.keys(c.wallets).length >= MAX_PER_CHAT) return send(chat, `You can watch up to ${MAX_PER_CHAT} wallets.`);
    c.wallets[a] ||= {}; dirty = true; save();
    const h = await healthOf([a]).catch(() => null);
    return send(chat, `Watching ${short(a)} ✅\n${h ? describe(h[a]) : 'I will check it within a minute.'}\nI will message you if health falls below ${WARN.toFixed(2)}, and again below ${URGENT.toFixed(2)}.`);
  }
  if (cmd === '/stop') {
    if (!C) return send(chat, 'You are not watching any wallet.');
    if (arg && /^0x[0-9a-fA-F]{40}$/.test(arg)) { delete C.wallets[arg.toLowerCase()]; if (!Object.keys(C.wallets).length) delete DB.chats[chat]; }
    else delete DB.chats[chat];
    dirty = true; save(); return send(chat, 'Stopped ✅');
  }
  if (cmd === '/status') {
    const ws = Object.keys(C?.wallets || {}); if (!ws.length) return send(chat, 'You are not watching any wallet. Send /watch 0x…');
    const h = await healthOf(ws).catch(() => null);
    if (!h) return send(chat, 'Could not read Elysium right now. Try again in a minute.');
    return send(chat, ws.map(a => `${short(a)}\n${describe(h[a])}`).join('\n\n'));
  }
  return send(chat, HELP);
}
function describe(byMarket) {
  const lines = Object.entries(byMarket || {}).filter(([, v]) => v != null).map(([m, v]) => `• ${m}: health ${v.toFixed(2)}${v < URGENT ? ' 🔴' : v < WARN ? ' 🟠' : ' 🟢'}`);
  return lines.length ? lines.join('\n') : 'No open loan right now.';
}

/* ---------- Elysium reads (one JSON-RPC batch) ---------- */
async function healthOf(wallets) {
  const calls = [];
  for (const a of wallets) for (const m of MARKETS) calls.push({ a, m: m.name, data: SEL_HEALTH + a.slice(2).padStart(64, '0'), to: m.addr });
  const out = {}; wallets.forEach(a => { out[a] = {}; });
  for (let i = 0; i < calls.length; i += 50) {
    const part = calls.slice(i, i + 50);
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify(part.map((c, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_call', params: [{ to: c.to, data: c.data }, 'latest'] }))) });
    const j = await r.json(); if (!Array.isArray(j)) throw new Error('RPC batch failed');
    for (const x of j) {
      const c = part[x.id]; if (!c || x.error || !x.result || x.result === '0x') continue;   // e.g. oracle stale: skip, never guess
      const v = BigInt(x.result.slice(0, 66));
      out[c.a][c.m] = v === MAXU ? null : Number(v) / 1e4;
    }
    await sleep(200);
  }
  return out;
}

async function check() {
  const all = [...new Set(Object.values(DB.chats).flatMap(c => Object.keys(c.wallets)))];
  if (!all.length) return;
  const h = await healthOf(all);
  for (const [chat, c] of Object.entries(DB.chats)) for (const [a, st] of Object.entries(c.wallets)) for (const m of MARKETS) {
    const v = h[a]?.[m.name]; if (v === undefined) continue;        // read failed: keep the old state
    const prev = st[m.name] || 'ok';
    const now = v == null || v >= REARM ? 'ok' : v < URGENT ? 'urgent' : v < WARN ? 'warn' : prev === 'ok' ? 'ok' : prev;
    if (now !== prev) { st[m.name] = now; dirty = true; }
    if (now === 'urgent' && prev !== 'urgent')
      await send(chat, `🔴 URGENT · ${short(a)} · ${m.name} market\nHealth ${v.toFixed(2)}. Below 1.00 the loan can be liquidated.\nRepay part of the loan or add collateral now: ${m.page}`);
    else if (now === 'warn' && prev === 'ok')
      await send(chat, `🟠 Heads up · ${short(a)} · ${m.name} market\nHealth ${v.toFixed(2)}, below ${WARN.toFixed(2)}.\nConsider repaying a bit or adding collateral: ${m.page}`);
  }
  save();
}

/* ---------- /stats: live numbers ---------- */
const fmt = (v, d = 0) => '$' + v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pad64 = a => a.replace(/^0x/, '').toLowerCase().padStart(64, '0');
// The public Elysium RPC rate-limits (8 Dec: the money feed failed every minute with "Rate Limit Exceeded").
// One call at a time through a shared gate, and a rate limit is waited out and retried instead of failing the cycle.
const isLimit = m => /rate limit|too many|429|get an api key/i.test(String(m || ''));
let gate = Promise.resolve();
function rpc1(method, params) {
  const run = async () => {
    for (let k = 0; ; k++) {
      let msg;
      try {
        const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch { j = null; }
        if (j && !j.error && 'result' in j) { await sleep(250); return j.result; }
        msg = j?.error?.message || txt.slice(0, 200) || `HTTP ${r.status}`;
        if (!isLimit(msg) && r.status !== 429) throw new Error(msg);
      } catch (e) { if (!isLimit(e.message) && !/fetch failed|timeout|aborted/i.test(e.message)) throw e; msg = e.message; }
      if (k >= 7) throw new Error(msg);
      await sleep(Math.min(30000, 2000 * 2 ** k) + Math.random() * 1000);   // 2s, 4s, 8s … up to 30s
    }
  };
  const p = gate.then(run, run); gate = p.catch(() => {}); return p;
}
async function rpcBatch(calls) {
  const out = []; for (const [method, params] of calls) out.push(await rpc1(method, params)); return out;
}
const callq = (to, data) => ['eth_call', [{ to, data }, 'latest']];
const num = (h, d) => Number(BigInt(h && h !== '0x' ? h.slice(0, 66) : '0x0')) / 10 ** d;
// This week's claimed fees are typed on the site after every claim: read them from there so there is one source of truth.
async function siteFees() {
  try {
    const html = await (await fetch(`https://${SITE}/`, { signal: AbortSignal.timeout(10000) })).text();
    const m = html.match(/feesClaimedUsd:\s*([\d.]+),\s*feesAsOf:\s*'([^']*)'/), w = html.match(/weekEnds:\s*'([^']+)'/);
    return m ? { usd: Number(m[1]), asOf: m[2], ends: w?.[1], splitDone: /feesAsOf:\s*'[^']*',\s*splitDone:\s*true/.test(html) } : null;
  } catch { return null; }
}
let STATS = { at: 0, text: '' }, lastGroupStats = 0;
async function statsText() {
  if (Date.now() - STATS.at < 60000 && STATS.text) return STATS.text;
  const q = [];
  STATS_MARKETS.forEach(m => q.push(callq(m.addr, '0x01e1d114'), callq(m.addr, '0xfc7b9c18')));
  q.push(callq(USDC, '0x70a08231' + pad64(WALLETS.audit)), callq(USDC, '0x70a08231' + pad64(WALLETS.rewards)), callq(ISOB, '0x70a08231' + pad64(WALLETS.rewards)));
  const [r, siteF] = await Promise.all([rpcBatch(q), siteFees()]); const fees = withNewSwaps(siteF);
  let k = 0, lent = 0, borrowed = 0; const per = [];
  for (const m of STATS_MARKETS) { const a = num(r[k++], 6), d = num(r[k++], 6); lent += a; borrowed += d; per.push(`${m.name} ${fmt(a)}`); }
  const audit = num(r[k++], 6), rwUsdc = num(r[k++], 6), rwIsob = num(r[k++], 18);
  const lines = [
    'Isobath live 🌊',
    '',
    `Lent: ${fmt(lent)} (${per.join(' · ')})`,
    `Borrowed: ${fmt(borrowed)}`,
    `Used: ${lent > 0 ? (borrowed / lent * 100).toFixed(1) : '0.0'}%`,
  ];
  if (fees) {
    const pot = fees.usd * 0.15, left = fees.ends ? new Date(fees.ends) - Date.now() : NaN;
    const when = left > 86400000 ? `in ${Math.floor(left / 86400000)} d ${Math.floor(left % 86400000 / 3600000)} h` : left > 0 ? `in ${Math.floor(left / 3600000)} h` : 'today';
    lines.push('', `Fees this week: ${fmt(fees.usd)} (as of ${fees.asOf})`, `ISOB rewards pot: ≈ ${fmt(pot)}, paid Friday 09:00 CET (${when})`);
  }
  lines.push('', `Audit fund: ${fmt(audit)}`, `Rewards wallet: ${fmt(rwUsdc)}${rwIsob >= 1 ? ` · ${Math.round(rwIsob).toLocaleString('en-US')} ISOB` : ''}`,
    '', `All numbers read live from Elysium · ${SITE}/#rewards`);
  STATS = { at: Date.now(), text: lines.join('\n') };
  return STATS.text;
}
async function statsReply(chat) {
  const inGroup = !/^\d+$/.test(chat);   // private chat ids are positive numbers, groups negative
  if (inGroup) { if (Date.now() - lastGroupStats < 30000) return; lastGroupStats = Date.now(); }
  const t = await statsText().catch(() => null);
  return send(chat, t || 'Could not read Elysium right now. Try again in a minute.');
}

/* ---------- money feed: every move of team money, posted in the group with its tx ---------- */
const NAMES = { [WALLETS.dev]: 'Team wallet', [WALLETS.rewards]: 'Rewards wallet', [WALLETS.audit]: 'Audit Fund' };
MARKETS.forEach(m => { NAMES[m.addr.toLowerCase()] = `${m.name} pool`; });
const isMarket = a => MARKETS.some(m => m.addr.toLowerCase() === a);
function describeMove(token, from, to, amount) {
  const amt = fmtAmt(token, amount);
  if (token === ISOB && BURN.has(to)) return `🔥 Burned ${amt}`;
  if (token === MONTRA && to === WALLETS.dev && !TEAM.has(from)) return `💰 Creator fees claimed: +${amt}`;
  if (from === WALLETS.rewards && token === ISOB) return `🎁 Weekly reward paid: ${amt} to ${short(to)}`;
  if (to === WALLETS.rewards && token === ISOB) return `🛒 Rewards wallet received ${amt}`;
  if (isMarket(to)) return `💧 ${amt}: ${NAMES[from]} → ${NAMES[to]}`;
  if (isMarket(from)) return `↩️ ${amt}: ${NAMES[from]} → ${NAMES[to]}`;
  if (to === WALLETS.audit) return `🛡 ${amt} moved to the Audit Fund`;
  if (to === WALLETS.rewards) return `🎁 ${amt} moved to the Rewards wallet`;
  if (from === WALLETS.audit) return `🛡 Audit Fund sent ${amt} to ${short(to)}`;
  if (from === WALLETS.rewards) return `🎁 Rewards wallet sent ${amt} to ${short(to)}`;
  if (token === MONTRA && from === WALLETS.dev && to === POOL_MANAGER) return `🌊 ${amt} added as ISOB liquidity, locked forever (position owned by 0x…dEaD)`;
  if (TEAM.has(from)) return `📤 ${NAMES[from]} sent ${amt} to ${short(to)}`;   // every other payment out of a team wallet
  return null;   // money coming in from outside (fee claims, swaps back) is not part of the feed
}
const TEAM = new Set(Object.values(WALLETS));
const POOL_MANAGER = '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1';   // Uniswap v4 on Elysium: MONTRA sent here without a swap back = liquidity added
const fmtAmt = (token, amount) => token === USDC ? fmt(amount, 2) : `${Math.round(amount).toLocaleString('en-US')} ${token === MONTRA ? 'MONTRA' : 'ISOB'}`;
const topicAddr = t => '0x' + t.slice(26).toLowerCase();
// Creator fees count up on their own (8 Dec): every MONTRA → USDC swap of the team wallet is stored with its block time.
// /stats shows the number typed on the site plus every fee swap made after the site's "as of" time, so nothing is counted twice.
async function recordFeeSwap(hash, block, usd) {
  DB.feeSwaps ||= [];
  if (DB.feeSwaps.some(x => x.hash === hash)) return;
  let ts = Date.now();
  try { ts = parseInt((await rpc1('eth_getBlockByNumber', ['0x' + block.toString(16), false])).timestamp, 16) * 1000; } catch {}
  DB.feeSwaps.push({ hash, ts, usd: Math.round(usd * 100) / 100 });
  DB.feeSwaps = DB.feeSwaps.slice(-300); dirty = true; save();
}
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function asOfTime(txt) {   // '8 Dec, 07:59 CET' → ms (CET = UTC+1)
  const m = String(txt || '').match(/(\d{1,2})\s+([A-Z][a-z]{2}),?\s+(\d{1,2}):(\d{2})/); if (!m || !(m[2] in MON)) return NaN;
  const now = new Date(); let y = now.getUTCFullYear();
  let t = Date.UTC(y, MON[m[2]], +m[1], +m[3] - 1, +m[4]);
  if (t - Date.now() > 180 * 86400000) t = Date.UTC(y - 1, MON[m[2]], +m[1], +m[3] - 1, +m[4]);
  return t;
}
const cetLabel = ms => { const d = new Date(ms + 3600000);
  return `${d.getUTCDate()} ${Object.keys(MON)[d.getUTCMonth()]}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} CET`; };
function withNewSwaps(fees) {
  if (!fees) return fees;
  const since = asOfTime(fees.asOf); if (!Number.isFinite(since)) return fees;
  if (fees.splitDone) return fees;   // the week's fees are split: the number on the site is final until the next week
  const extra = (DB.feeSwaps || []).filter(x => x.ts >= since + 60000);   // 'as of' is to the minute: a swap in that same minute is already in the site's number
  if (!extra.length) return fees;
  return { ...fees, usd: fees.usd + extra.reduce((a, x) => a + x.usd, 0), asOf: cetLabel(Math.max(...extra.map(x => x.ts))) };
}
async function feed() {
  const latest = parseInt((await rpcBatch([['eth_blockNumber', []]]))[0], 16);
  if (!DB.feedBlock) { DB.feedBlock = latest; dirty = true; save(); log('money feed starts at block', latest); return; }
  if (latest <= DB.feedBlock) return;
  const from = DB.feedBlock + 1, to = Math.min(latest, from + 2000);
  const watched = Object.values(WALLETS).map(a => '0x' + pad64(a));
  const q = [
    ['eth_getLogs', [{ fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), address: [USDC, ISOB, MONTRA], topics: [TOPIC_TRANSFER, watched] }]],
    ['eth_getLogs', [{ fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), address: [USDC, ISOB, MONTRA], topics: [TOPIC_TRANSFER, null, watched] }]],
  ];
  const [a, b] = await rpcBatch(q);
  const seen = new Set(), txs = new Map();
  for (const l of [...(a || []), ...(b || [])].sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16))) {
    const id = l.transactionHash + l.logIndex; if (seen.has(id)) continue; seen.add(id);
    const token = l.address.toLowerCase(), f = topicAddr(l.topics[1]), t = topicAddr(l.topics[2]);
    const amount = num(l.data, token === USDC ? 6 : 18); if (amount <= 0) continue;
    // Anyone can send dust to a public wallet (7 Dec bounty report, Brainrot_GG): money coming in from outside the team
    // is posted only above a small floor. Money leaving a team wallet is always posted, whatever the amount.
    if (!TEAM.has(f) && !isMarket(f) && amount < (MIN_IN[token] || 0)) continue;
    if (!txs.has(l.transactionHash)) { const arr = []; arr.block = parseInt(l.blockNumber, 16); txs.set(l.transactionHash, arr); }
    txs.get(l.transactionHash).push({ token, f, t, amount });
  }
  const posts = [];
  for (const [hash, moves] of txs) {
    const lines = [], used = new Set();
    // a swap: the same team wallet pays one token out and gets the other back in the same transaction
    for (const w of TEAM) {
      const out = moves.find(m => m.f === w && !TEAM.has(m.t) && !isMarket(m.t) && !BURN.has(m.t));
      const inn = out && moves.find(m => m.t === w && m.token !== out.token && !TEAM.has(m.f) && !isMarket(m.f));
      if (out && inn) {
        lines.push(`🔄 ${NAMES[w]} swapped ${fmtAmt(out.token, out.amount)} → ${fmtAmt(inn.token, inn.amount)}`); used.add(out); used.add(inn);
        if (w === WALLETS.dev && out.token === MONTRA && inn.token === USDC) await recordFeeSwap(hash, moves.block, inn.amount);
      }
    }
    for (const m of moves) { if (used.has(m)) continue; const what = describeMove(m.token, m.f, m.t, m.amount); if (what) lines.push(what); }
    if (lines.length) posts.push(`${lines.join('\n')}\n${EXPLORER}/tx/${hash}`);
  }
  for (const p of posts.slice(0, MAX_POSTS)) { await send(GROUP, p); await sleep(1500); }
  if (posts.length > MAX_POSTS) await send(GROUP, `…and ${posts.length - MAX_POSTS} more team-wallet moves in this batch. All of them are on the explorer: ${EXPLORER}/address/${WALLETS.dev}`);
  DB.feedBlock = to; DB.feedLag = latest - to; dirty = true; save();
  if (posts.length) STATS.at = 0;
  if (posts.length) log('money feed posted', posts.length);
  if (latest - to > 0) log(`money feed catching up: block ${to}, ${latest - to} blocks behind`);
}

/* ---------- loops ---------- */
async function pollTelegram() {
  for (;;) {
    try {
      const ups = await tg('getUpdates', { offset: DB.offset, timeout: 30, allowed_updates: ['message'] });
      for (const u of ups) { DB.offset = u.update_id + 1; dirty = true; if (u.message) await onMessage(u.message).catch(e => log('message error', e.message)); }
      save();
    } catch (e) { log('telegram error:', e.message); await sleep(5000); }
  }
}
// Two separate loops (7 Dec bounty report): liquidation checks never wait behind the money feed.
const ago = s => s < 120 ? `${Math.round(s)}s ago` : `${Math.round(s / 60)} min ago`;
async function keeperAges() {
  const out = {};
  const r = await Promise.all(KEEPERS.map(k => fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getStorageAt', params: [ORACLE, k.slot, 'latest'] }) }).then(x => x.json())));
  const now = Date.now() / 1000;
  KEEPERS.forEach((k, i) => { if (!r[i]?.result) throw new Error('storage read failed'); const ts = Number(BigInt(r[i].result) & ((1n << 64n) - 1n)); out[k.name] = ts > 0 ? Math.max(0, now - ts) : null; });
  return out;
}
async function keeperWatch() {
  const ages = await keeperAges();
  for (const k of KEEPERS) {
    const age = ages[k.name]; if (age == null) continue;
    const down = !!DB.keeperDown[k.name];
    if (!down && age > KEEPER_SILENT_S) {
      DB.keeperDown[k.name] = Date.now(); dirty = true;
      for (const c of DB.keeperChats) await send(c, `⚠️ ${k.name} keeper: no new price for ${ago(age)}. After 15 min the market pauses new borrows; repay and withdrawals keep working. Check Railway logs.`);
    } else if (down && age < 120) {
      delete DB.keeperDown[k.name]; dirty = true;
      for (const c of DB.keeperChats) await send(c, `✅ ${k.name} keeper is posting again (last price ${ago(age)}).`);
    }
  }
  save();
}
async function loopKeepers() {
  for (;;) { try { await keeperWatch(); } catch (e) { log('keeper watch error:', e.message); } await sleep(60000); }
}
async function loopCheck() {
  for (;;) {
    try { await check(); } catch (e) { log('check error:', e.message); }
    await sleep(EVERY_MS);
  }
}
async function loopFeed() {
  for (;;) {
    let behind = false;
    try { await feed(); behind = (DB.feedLag || 0) > 0; } catch (e) { log('feed error:', e.message); }
    await sleep(behind ? 2000 : EVERY_MS);   // catching up after an outage: a missed move is posted late, never skipped
  }
}
const me = await tg('getMe').catch(e => { console.error('Bad bot token:', e.message); process.exit(1); });
log(`Isobath alerts bot @${me.username} · ${Object.keys(DB.chats).length} chats · markets ${MARKETS.map(m => m.name).join(', ')} · every ${EVERY_MS / 1000}s · group ${GROUP} · data ${FILE}`);
pollTelegram(); loopCheck(); loopFeed(); loopKeepers();
