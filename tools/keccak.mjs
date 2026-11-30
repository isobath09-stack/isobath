// Minimal Keccak-256 (Ethereum variant, 0x01 padding) for verifying selectors/topics.
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n];
const ROT = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const M = (1n << 64n) - 1n;
const rotl = (x, n) => n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M;
function f(s) {
  for (let r = 0; r < 24; r++) {
    const C = [0,1,2,3,4].map(x => s[x]^s[x+5]^s[x+10]^s[x+15]^s[x+20]);
    for (let x = 0; x < 5; x++) { const D = C[(x+4)%5] ^ rotl(C[(x+1)%5], 1); for (let y = 0; y < 25; y += 5) s[y+x] ^= D; }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5*((2*x+3*y)%5)] = rotl(s[x+5*y], ROT[x+5*y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x+5*y] = B[x+5*y] ^ ((~B[(x+1)%5+5*y] & M) & B[(x+2)%5+5*y]);
    s[0] ^= RC[r];
  }
}
export function keccak256(str) {
  const bytes = [...new TextEncoder().encode(str)];
  const rate = 136; bytes.push(0x01); while (bytes.length % rate) bytes.push(0); bytes[bytes.length-1] |= 0x80;
  const s = new Array(25).fill(0n);
  for (let o = 0; o < bytes.length; o += rate) {
    for (let i = 0; i < rate/8; i++) { let v = 0n; for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(bytes[o+i*8+b]); s[i] ^= v; }
    f(s);
  }
  let out = ''; for (let i = 0; i < 4; i++) { let v = s[i]; for (let b = 0; b < 8; b++) { out += (v & 0xffn).toString(16).padStart(2,'0'); v >>= 8n; } }
  return '0x' + out;
}
const sigs = process.argv.slice(2);
for (const s of sigs) { const h = keccak256(s); console.log(s.includes('(') && !s.startsWith('event ') ? h.slice(0,10) : h, s); }
