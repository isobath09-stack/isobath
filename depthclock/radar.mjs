// Elysium Liquidity Radar, server side (7 Dec 2026): measures the board every 5 minutes with the exact same code as the
// site, so a phone opening useisobath.xyz/#radar gets the numbers instantly instead of making hundreds of RPC calls.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
// Self-contained on purpose: the Railway service may only see this folder (no ../js).
const ELYSIUM = { rpc: 'https://rpc.elysium.kinetiq.xyz', explorer: 'https://elysium.kinetiq.xyz/explorer',
  WHYPE: '0xba876237b0f021a6c6d852d6c26e107997cc5e81', USDC: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65' };
/* keccak-256, copied from js/evm.js */
const hexToBytes = h => { h = h.replace(/^0x/, ''); if (h.length % 2) h = '0' + h; const b = new Uint8Array(h.length / 2); for (let i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16); return b; };
const bytesToHex = b => '0x' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');

/* ---------- keccak-256 ---------- */
const RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
const ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n ? ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64 : x);
function keccakF(A) {
  for (const rc of RC) {
    const C = [0, 1, 2, 3, 4].map(x => A[x][0] ^ A[x][1] ^ A[x][2] ^ A[x][3] ^ A[x][4]);
    const D = [0, 1, 2, 3, 4].map(x => C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1));
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) A[x][y] ^= D[x];
    const B = [0, 1, 2, 3, 4].map(() => [0n, 0n, 0n, 0n, 0n]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y][(2 * x + 3 * y) % 5] = rotl(A[x][y], ROT[x][y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) A[x][y] = B[x][y] ^ ((~B[(x + 1) % 5][y] & M64) & B[(x + 2) % 5][y]);
    A[0][0] ^= rc;
  }
}
function keccak256(input) {
  const msg = typeof input === 'string' ? (input.startsWith('0x') ? hexToBytes(input) : new TextEncoder().encode(input)) : input;
  const rate = 136, padLen = rate - (msg.length % rate), p = new Uint8Array(msg.length + padLen);
  p.set(msg); p[msg.length] ^= 0x01; p[p.length - 1] ^= 0x80;
  const A = [0, 1, 2, 3, 4].map(() => [0n, 0n, 0n, 0n, 0n]);
  for (let off = 0; off < p.length; off += rate) {
    for (let j = 0; j < rate / 8; j++) { let w = 0n; for (let k = 7; k >= 0; k--) w = (w << 8n) | BigInt(p[off + j * 8 + k]); A[j % 5][Math.floor(j / 5)] ^= w; }
    keccakF(A);
  }
  const out = new Uint8Array(32);
  for (let j = 0; j < 4; j++) { let w = A[j % 5][Math.floor(j / 5)]; for (let k = 0; k < 8; k++) { out[j * 8 + k] = Number(w & 0xffn); w >>= 8n; } }
  return bytesToHex(out);
}


globalThis.__m = {
  config: { ELYSIUM },
  rpcfast: { rpcBatch: async () => { throw new Error('not used'); } },
  evm: { keccak256 },
  fmt: { esc: s => String(s), usd: v => '$' + Math.round(v), short: a => a.slice(0, 6) + '…' + a.slice(-4) },
};
const code = fs.readFileSync(fileURLToPath(new URL('./radar-core.js', import.meta.url)), 'utf8');
// eslint-disable-next-line no-new-func
new Function(code)();
const { loadRadar, radarState } = globalThis.__m.radar;

// the last board is kept on disk, so a restart or redeploy serves it at once instead of "still running"
const SNAP = (process.env.DATA_DIR || './data') + '/radar.json';
let snapshot = null;
try { snapshot = fs.readFileSync(SNAP, 'utf8'); } catch {}
export const radarJson = () => snapshot;
export async function measureRadar(log = () => {}) {
  const R = radarState(); R.at = 0;   // force a full pass
  await loadRadar(() => {});
  const rows = [...R.rows.values()].filter(r => r.bands || r.note).map(({ others, readError, ...r }) => r);
  if (rows.some(r => r.bands)) { snapshot = JSON.stringify({ at: Date.now(), order: R.order, rows }); try { fs.mkdirSync(SNAP.replace(/\/[^/]+$/, ''), { recursive: true }); fs.writeFileSync(SNAP, snapshot); } catch {} }
  log(`radar measured: ${rows.filter(r => r.bands).length} of ${rows.length} tokens`);
}
