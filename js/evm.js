// Minimal EVM signing kit, dependency-free: keccak-256, RLP, secp256k1 ECDSA, EIP-1559 transactions.
// Used only by the keeper. Verified in tests/evm.test.mjs against known vectors and by signature recovery.

/* ---------- bytes ---------- */
export const hexToBytes = h => { h = h.replace(/^0x/, ''); if (h.length % 2) h = '0' + h; const b = new Uint8Array(h.length / 2); for (let i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16); return b; };
export const bytesToHex = b => '0x' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const bigToBytes = v => { v = BigInt(v); if (v === 0n) return new Uint8Array(0); let h = v.toString(16); return hexToBytes(h.length % 2 ? '0' + h : h); };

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
export function keccak256(input) {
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

/* ---------- RLP ---------- */
const rlpLen = (len, off) => (len < 56 ? new Uint8Array([off + len]) : (() => { const l = bigToBytes(len); return concat(new Uint8Array([off + 55 + l.length]), l); })());
export function rlp(item) {
  if (Array.isArray(item)) { const body = concat(...item.map(rlp)); return concat(rlpLen(body.length, 0xc0), body); }
  const b = item instanceof Uint8Array ? item : typeof item === 'string' ? hexToBytes(item) : bigToBytes(item);
  if (b.length === 1 && b[0] < 0x80) return b;
  return concat(rlpLen(b.length, 0x80), b);
}

/* ---------- secp256k1 ---------- */
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const mod = (a, m) => ((a % m) + m) % m;
function inv(a, m) { let [x, y, r0, r1] = [0n, 1n, m, mod(a, m)]; while (r1) { const q = r0 / r1; [x, y] = [y, x - q * y]; [r0, r1] = [r1, r0 - q * r1]; } return mod(x, m); }
function add(p, q) {
  if (!p) return q; if (!q) return p;
  if (p[0] === q[0] && mod(p[1] + q[1], P) === 0n) return null;
  const l = p[0] === q[0] ? mod(3n * p[0] * p[0] * inv(2n * p[1], P), P) : mod((q[1] - p[1]) * inv(q[0] - p[0], P), P);
  const x = mod(l * l - p[0] - q[0], P);
  return [x, mod(l * (p[0] - x) - p[1], P)];
}
export function mul(k, p = G) { let r = null; for (; k > 0n; k >>= 1n, p = add(p, p)) if (k & 1n) r = add(r, p); return r; }
function randomScalar() {
  const b = new Uint8Array(32);
  for (;;) { crypto.getRandomValues(b); const k = BigInt(bytesToHex(b)); if (k > 0n && k < N) return k; }
}
// ECDSA over a 32-byte digest; returns { v (27/28), r, s } with low-s, as Solidity's ecrecover expects.
export function sign(digestHex, pkHex) {
  const z = BigInt(digestHex), d = BigInt(pkHex);
  for (;;) {
    const k = randomScalar(), R = mul(k), r = mod(R[0], N);
    if (!r) continue;
    let s = mod(inv(k, N) * (z + r * d), N); if (!s) continue;
    let rec = Number(R[1] & 1n);
    if (s > N / 2n) { s = N - s; rec ^= 1; }
    return { v: 27 + rec, r, s };
  }
}
export function addressOf(pkHex) {
  const Q = mul(BigInt(pkHex));
  const pub = Q[0].toString(16).padStart(64, '0') + Q[1].toString(16).padStart(64, '0');
  return '0x' + keccak256('0x' + pub).slice(-40);
}

/* ---------- EIP-1559 transaction ---------- */
// tx: { chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gas, to, value, data } (numbers/bigints/hex) -> raw signed hex
export function signTx1559(tx, pkHex) {
  const fields = [BigInt(tx.chainId), BigInt(tx.nonce), BigInt(tx.maxPriorityFeePerGas), BigInt(tx.maxFeePerGas), BigInt(tx.gas),
    hexToBytes(tx.to), BigInt(tx.value || 0), hexToBytes(tx.data || '0x'), []];
  const hash = keccak256(concat(new Uint8Array([2]), rlp(fields)));
  const { v, r, s } = sign(hash, pkHex);
  return bytesToHex(concat(new Uint8Array([2]), rlp([...fields, BigInt(v - 27), r, s])));
}
