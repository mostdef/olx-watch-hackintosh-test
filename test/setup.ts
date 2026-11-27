// Preloaded before every test file: keep ALL storage (photos, thumbs, cache, categories) out of the real ./data directory.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scratchDir } from '../scripts/lib/tmprun.mjs';
// One directory per test process (they run in parallel), removed on exit. TMPDIR points into it, so every mkdtemp(tmpdir()) in a test goes with it.
const run = scratchDir('test', { unique: true, killChildren: false, root: tmpdir() });
process.env.TMPDIR = run.dir;
process.env.OLX_WATCH_DATA = mkdtempSync(join(run.dir, 'olxw-test-data-'));
delete process.env.OLX_WATCH_DB; delete process.env.OLX_WATCH_PHOTOS; delete process.env.OLX_WATCH_CACHE; delete process.env.OLX_WATCH_THUMBS;
