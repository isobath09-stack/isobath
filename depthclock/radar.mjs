// Elysium Liquidity Radar, server side (7 Dec 2026): measures the board every 5 minutes with the exact same code as the
// site, so a phone opening useisobath.xyz/#radar gets the numbers instantly instead of making hundreds of RPC calls.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keccak256 } from '../js/evm.js';
import { ELYSIUM } from '../js/config.js';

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

let snapshot = null;
export const radarJson = () => snapshot;
export async function measureRadar(log = () => {}) {
  const R = radarState(); R.at = 0;   // force a full pass
  await loadRadar(() => {});
  const rows = [...R.rows.values()].filter(r => r.bands || r.note).map(({ others, readError, ...r }) => r);
  if (rows.some(r => r.bands)) snapshot = JSON.stringify({ at: Date.now(), order: R.order, rows });
  log(`radar measured: ${rows.filter(r => r.bands).length} of ${rows.length} tokens`);
}
