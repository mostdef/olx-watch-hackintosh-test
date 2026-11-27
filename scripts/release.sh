#!/bin/zsh
# Promote the committed dev branch to the production worktree (~/olx-watch-release) — only after typecheck + tests pass,
# with a post-restart health check and automatic rollback. Half-finished edits in the dev tree are never live.
set -e
DEV="$(cd "$(dirname "$0")/.." && pwd)"; REL="${OLX_WATCH_RELEASE:-$HOME/olx-watch-release}"; LABEL=local.olx-watch
cd "$DEV"
[ -z "$(git status --porcelain)" ] || { echo "✗ dev tree has uncommitted changes — commit first (the release only ships commits)"; exit 1; }
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
trap 'node "$DEV/scripts/check-temp.mjs" || true' EXIT   # leftover test copies are reported (never deleted), whether the release passed or not
# A server left over on a gate port would be tested instead of this build.
for p in 4815 4816 4817 4819 4823 4824 4831 4832 4833 4875; do if lsof -nP -iTCP:$p -sTCP:LISTEN >/dev/null 2>&1; then echo "✗ port $p is already in use (a test server left running, or another run) — nothing released"; exit 1; fi; done
echo "▸ typecheck + tests on $BRANCH @ $(git rev-parse --short HEAD)"; npm run -s typecheck; npm test --silent >/dev/null || { echo "✗ tests failed — nothing released"; exit 1; }
echo "▸ e2e (real taps, iPhone UA, service worker) on a copy of the DB"; node scripts/e2e-reject.mjs >/tmp/olxw-e2e.log 2>&1 || { tail -15 /tmp/olxw-e2e.log; echo "✗ e2e failed — nothing released"; exit 1; }
echo "▸ e2e stalls (every view × hang / HTTP 500 / offline → error state + Retry, never an endless skeleton)"; node scripts/e2e-stall.mjs >/tmp/olxw-stall.log 2>&1 || { tail -30 /tmp/olxw-stall.log; echo "✗ stall e2e failed — nothing released"; exit 1; }
echo "▸ e2e live scan log (fake OLX: open panel, lines stream in, close/re-attach, errors and partial, single item)"; node scripts/e2e-scan.mjs >/tmp/olxw-scan.log 2>&1 || { tail -15 /tmp/olxw-scan.log; echo "✗ scan log e2e failed — nothing released"; exit 1; }
echo "▸ telemetry (beacon, worker log, stuck load, network test page, request log)"; node scripts/telemetry-check.mjs >/tmp/olxw-tele.log 2>&1 || { tail -20 /tmp/olxw-tele.log; echo "✗ telemetry check failed — nothing released"; exit 1; }
echo "▸ cold start on the phone-path model (TLS+H2 front, tunnel asleep after idle: content < 1 s warm, < 4 s cold, approve < 400 ms)"; node scripts/coldstart.mjs --check --runs 2 >/tmp/olxw-cold.log 2>&1 || { tail -25 /tmp/olxw-cold.log; echo "✗ cold-start budget exceeded — nothing released"; exit 1; }
echo "▸ perf budgets (iPhone-class: CPU 4x, 100 ms RTT, 5 Mbit) on a copy of the DB"; node scripts/perf-profile.mjs --check --net lte100 >/tmp/olxw-perf.log 2>&1 || { tail -25 /tmp/olxw-perf.log; echo "✗ perf budget exceeded — nothing released"; exit 1; }
PREV="$(git -C "$REL" rev-parse HEAD)"
echo "▸ fast-forward release $(git -C "$REL" rev-parse --short HEAD) → $(git rev-parse --short HEAD)"
git -C "$REL" merge --ff-only "$BRANCH" >/dev/null
if ! git -C "$REL" diff --quiet "$PREV" HEAD -- package-lock.json; then (cd "$REL" && npm ci --silent); fi
launchctl kickstart -k "gui/$(id -u)/$LABEL"
for i in {1..30}; do sleep 1; if curl -fs -m 2 http://127.0.0.1:${PORT:-4747}/healthz >/dev/null 2>&1; then echo "✓ released $(git -C "$REL" rev-parse --short HEAD), healthz ok"; exit 0; fi; done
echo "✗ new release did not become healthy — rolling back to $PREV"
git -C "$REL" reset --hard "$PREV" >/dev/null; (cd "$REL" && npm ci --silent); launchctl kickstart -k "gui/$(id -u)/$LABEL"; exit 1
