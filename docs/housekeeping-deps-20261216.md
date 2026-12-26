# Dependency audit — 2026-12-16

Branch: `housekeeping/deps-20261216`, based on local `release` commit
`8e28e00a1cb0c39129adec7a396f6ce40ff550d4`. The dispatched branch contained
only the initial README, so the audit uses the current release application.
Environment: Node `v22.15.0`, npm `10.9.2`, macOS arm64.

## Applied updates

Only patch changes to the previously locked direct versions were installed;
the corresponding manifest minimums and lockfile were updated together.

| Package | Baseline locked | Updated locked |
| --- | --- | --- |
| `@hono/node-server` | 1.19.19 | 1.19.20 |
| `hono` | 4.13.20 | 4.13.27 |
| `sharp` | 0.35.5 | 0.35.6 |
| `@types/node` | 22.20.5 | 22.20.8 |
| `tsx` | 4.23.15 | 4.23.16 |

Sharp's platform packages also moved from 0.35.5 to 0.35.6 and its bundled
libvips packages from 1.3.4 to 1.3.5. No dependencies were added or removed.
`web-push` 4.0.0 and TypeScript 5.9.3 remain unchanged.

## Deferred major upgrades

Registry results from `npm outdated --json` on this date:

| Package | Installed after audit | Latest | Reason deferred |
| --- | --- | --- | --- |
| `@hono/node-server` | 1.19.20 | 2.1.13 | Major; needed to clear the advisory below |
| `hono` | 4.13.27 | 5.0.3 | Major; review migration and adapter peer compatibility |
| `@types/node` | 22.20.8 | 26.6.12 | Major; retain types matching Node 22 |
| `typescript` | 5.9.3 | 7.0.2 | Major; compiler migration needs separate review |

After the updates, every direct dependency equals npm's `wanted` version.
`npm outdated` still exits 1 because these four newer major versions exist.

## Vulnerabilities

`npm audit --json` reports the same **one moderate vulnerability** before and
after the updates, with zero low, high, or critical findings (exit 1).

- Package: `@hono/node-server`, 1.19.19 before / 1.19.20 after.
- Advisory: [GHSA-rmxm-3fg6-px4f / CVE-2026-118663](https://github.com/advisories/GHSA-rmxm-3fg6-px4f), CVSS 5.3.
- Affected range: `>=1.19.10 <2.1.3`; patched in **2.1.3**.
- The adapter's `serveStatic` helper decodes paths twice, potentially bypassing
  middleware on static prefixes. The advisory says applications serving only
  public files are unaffected.
- Source inspection found only the adapter's `serve` import in `src/server.ts`;
  `src/api.ts` uses a local static-file handler. This suggests the vulnerable
  adapter helper is not exercised by this application; this is a source-based
  assessment, not an exploit test, and the installed package remains flagged.
- The final audit explicitly proposes 2.1.13 as a semver-major fix. It was
  deferred under the patch/minor-only instruction; no forced audit fix or
  downgrade was applied.

## Verification against baseline

Both runs used a fresh `npm ci --no-audit --no-fund` installation.

| Command | Baseline | Updated |
| --- | --- | --- |
| `npm ci --no-audit --no-fund` | Pass | Pass |
| `npm run typecheck` | Pass | Pass |
| `npm test` | 244 pass / 1 fail | 244 pass / 1 fail |
| `npm audit --json` | 1 moderate | 1 moderate |

The identical known failure is `every sort order, nulls always last,
deterministic tie-breaks`, at `test/sorting.test.ts:48`: discount sorting expects
`['e', 'a', 'c', 'b']` and returns `['e', 'c', 'b', 'a']` in both runs. No new
test failures were observed. `git diff --check` passes. No browser/release gates
were run, and no application code or tests were changed.

Raw command output is retained locally in `/tmp/olx-deps-20261216/` (temporary,
not committed). All changes remain on the local audit branch; no merge, push,
PR, approval, or external comment was performed.

## End-of-session usage

Attempted `/status` in this worker's Orca chat at the end of the audit; its
command picker reports **"No matching commands or skills"**, so the command
cannot execute on this chat surface. Refreshed Orca's Codex usage instead and
cross-checked the exact reset timestamps with `orca account list --json`.
Snapshot updated **2026-12-16 11:04:32 CET** (`Europe/Warsaw`):

| Window | Used | Resets |
| --- | --- | --- |
| 5-hour | 10% | 2026-12-16 16:00:58 CET |
| Weekly | 2% | 2026-12-23 11:00:58 CET |
