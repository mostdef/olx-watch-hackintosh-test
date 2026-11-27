// Warns (never deletes) when leftover olxw-* folders are piling up in the OS temp dirs. Run by scripts/release.sh.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerAlive } from './lib/tmprun.mjs';

const MAX_DIRS = 5, MAX_BYTES = 1e9;
// Real extra disk only: files with other hard links (the photos) cost nothing. APFS clones can't be told apart, so this is an upper bound.
function ownBytes(p) {
  let st; try { st = lstatSync(p); } catch { return 0; }
  if (st.isDirectory()) { try { return readdirSync(p).reduce((n, e) => n + ownBytes(join(p, e)), 0); } catch { return 0; } }
  return st.nlink > 1 ? 0 : st.blocks * 512;
}
const roots = [...new Set([tmpdir(), '/tmp'].map((r) => { try { return realpathSync(r); } catch { return null; } }).filter(Boolean))];
const left = roots.flatMap((r) => readdirSync(r, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('olxw-') && e.name !== 'olxw-shots-gate')   // (the gate's screenshots: one fixed folder, kept on purpose)
  .map((e) => join(r, e.name)).filter((p) => !(p.includes('/olxw-run-') && ownerAlive(p))));
const bytes = left.reduce((n, p) => n + ownBytes(p), 0), mb = (bytes / 1e6).toFixed(0);
if (left.length > MAX_DIRS || bytes > MAX_BYTES) console.log(`⚠ ${left.length} leftover olxw-* folders in the temp dir (${mb} MB, e.g. ${left.slice(0, 3).join(', ')}). Nothing was deleted; check them and remove by hand.`);
else console.log(`temp dir: ${left.length} leftover olxw-* folder(s), ${mb} MB`);
