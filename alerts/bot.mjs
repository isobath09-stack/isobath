// Isobath liquidation alerts — Telegram bot (7 Dec 2026, idea from Born in the community).
// READ-ONLY: it reads healthBps() of public Isobath markets on Elysium. No wallet key, no transactions.
// Users start the bot themselves (bots cannot message first) and send /watch 0xTheirWallet.
// Alerts: health below WARN (1.30) and below URGENT (1.10), once per level, re-armed after it recovers above REARM (1.40).
// Env: TG_BOT_TOKEN (from @BotFather, secret, set only in Railway Variables). Optional: RPC, DATA_DIR, EVERY_MS.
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
  { name: 'HYPE (v12)', addr: '0x794e468D4685Cf97c87a6D28F8b3DE17ac11A525', page: `${SITE}/#borrow` },
];
const SEL_HEALTH = '0x97b09b28';
const MAXU = (1n << 256n) - 1n;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = a => a.slice(0, 6) + '…' + a.slice(-4);

/* ---------- storage: { chats: { [chatId]: { wallets: { [addr]: { [market]: 'ok'|'warn'|'urgent' } } } } } ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
const FILE = path.join(DATA_DIR, 'alerts.json');
let DB = { chats: {}, offset: 0 };
try { DB = JSON.parse(fs.readFileSync(FILE, 'utf8')); DB.chats ||= {}; DB.offset ||= 0; } catch { log('no saved subscriptions yet, starting fresh'); }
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

I only read public data. I never ask for keys, seed phrases or signatures, and I never send links to "fix" or "claim" anything. Admins never DM first.`;

async function onMessage(m) {
  const chat = String(m.chat?.id || ''); if (!chat || m.chat?.type !== 'private') return;   // private chats only
  const text = String(m.text || '').trim(), [cmd0, arg] = text.split(/\s+/), cmd = cmd0.toLowerCase().replace(/@\w+$/, '');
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
async function loopCheck() {
  for (;;) {
    try { await check(); } catch (e) { log('check error:', e.message); }
    await sleep(EVERY_MS);
  }
}
const me = await tg('getMe').catch(e => { console.error('Bad bot token:', e.message); process.exit(1); });
log(`Isobath alerts bot @${me.username} · ${Object.keys(DB.chats).length} chats · markets ${MARKETS.map(m => m.name).join(', ')} · every ${EVERY_MS / 1000}s · data ${FILE}`);
pollTelegram(); loopCheck();
