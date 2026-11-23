// Preloaded before every test file: keep ALL storage (photos, thumbs, cache, categories) out of the real ./data directory.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.OLX_WATCH_DATA = mkdtempSync(join(tmpdir(), 'olxw-test-data-'));
delete process.env.OLX_WATCH_DB; delete process.env.OLX_WATCH_PHOTOS; delete process.env.OLX_WATCH_CACHE; delete process.env.OLX_WATCH_THUMBS;
