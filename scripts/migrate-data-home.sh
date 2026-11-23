#!/bin/zsh
# Copy (never move) the production data to a stable home outside any worktree, verify it, repoint launchd, start, health-check.
# The old folder is left untouched as a safety copy. Usage: scripts/migrate-data-home.sh [NEW_HOME]
set -e
NEW="${1:-$HOME/olx-watch-data}"
OLD="${OLX_WATCH_OLD_DATA:-$(cd "$(dirname "$0")/.." && pwd)/data}"
REL="${OLX_WATCH_RELEASE:-$HOME/olx-watch-release}"; UIDN="$(id -u)"
PL="$HOME/Library/LaunchAgents/local.olx-watch.plist"; WD="$HOME/Library/LaunchAgents/local.olx-watch.watchdog.plist"
[ -d "$OLD" ] || { echo "✗ old data dir not found: $OLD"; exit 1; }
[ -e "$NEW/olx-watch.db" ] && { echo "✗ $NEW already contains a database — refusing to overwrite"; exit 1; }
echo "▸ stopping the service (no writes during the copy)"
launchctl bootout "gui/$UIDN/local.olx-watch.watchdog" 2>/dev/null || true; launchctl bootout "gui/$UIDN/local.olx-watch" 2>/dev/null || true; sleep 2
echo "▸ consistent DB copy (WAL checkpoint, then SQLite backup)"
mkdir -p "$NEW"; sqlite3 "$OLD/olx-watch.db" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null; sqlite3 "$OLD/olx-watch.db" ".backup '$NEW/olx-watch.db'"
echo "▸ copying files (photos, thumbs, cache, archive, categories) — originals stay in place"
for d in photos thumbs cache archive; do [ -d "$OLD/$d" ] && rsync -a "$OLD/$d/" "$NEW/$d/"; done
[ -f "$OLD/categories.json" ] && cp -p "$OLD/categories.json" "$NEW/"
mkdir -p "$NEW/archive"
echo "▸ verifying"
tables=(items offers offer_items price_history scrape_runs offer_moves offer_blocks mail_log push_subscriptions kv)
for t in $tables; do a=$(sqlite3 "$OLD/olx-watch.db" "select count(*) from $t" 2>/dev/null || echo -); b=$(sqlite3 "$NEW/olx-watch.db" "select count(*) from $t" 2>/dev/null || echo -); [ "$a" = "$b" ] && echo "  rows $t: $a ✓" || { echo "  ✗ rows $t differ: $a vs $b"; exit 1; }; done
for d in photos thumbs; do
  if [ -d "$OLD/$d" ]; then
    A=$(cd "$OLD/$d" && find . -type f | sort | xargs -I{} shasum -a 256 {} | shasum -a 256 | cut -d' ' -f1); B=$(cd "$NEW/$d" && find . -type f | sort | xargs -I{} shasum -a 256 {} | shasum -a 256 | cut -d' ' -f1)
    n=$(cd "$NEW/$d" && find . -type f | wc -l | tr -d ' '); [ "$A" = "$B" ] && echo "  $d: $n files, checksums identical ✓" || { echo "  ✗ $d checksums differ"; exit 1; }
  fi
done
[ "$(sqlite3 "$NEW/olx-watch.db" 'pragma integrity_check')" = "ok" ] && echo "  integrity_check ok ✓"
echo "▸ .env: copy to the new home (chmod 600) and point the release checkout at it"
[ -e "$REL/.env" ] && cp -p "$(readlink "$REL/.env" 2>/dev/null || echo "$REL/.env")" "$NEW/.env" 2>/dev/null && chmod 600 "$NEW/.env" && ln -sfn "$NEW/.env" "$REL/.env" && echo "  $REL/.env -> $NEW/.env"
echo "▸ repointing launchd (OLX_WATCH_DATA=$NEW)"
for f in "$PL" "$WD"; do /usr/bin/sed -i '' "s#<string>[^<]*/data</string>#<string>$NEW</string>#; s#<string>[^<]*/olx-watch-data</string>#<string>$NEW</string>#" "$f"; done
sed -i '' "s#\(<key>StandardOutPath</key><string>\)[^<]*#\1$NEW/server.log#; s#\(<key>StandardErrorPath</key><string>\)[^<]*#\1$NEW/server.log#" "$PL"
sed -i '' "s#\(<key>StandardOutPath</key><string>\)[^<]*#\1$NEW/watchdog.out#; s#\(<key>StandardErrorPath</key><string>\)[^<]*#\1$NEW/watchdog.out#" "$WD"
launchctl bootstrap "gui/$UIDN" "$PL"; launchctl bootstrap "gui/$UIDN" "$WD"
for i in {1..30}; do sleep 1; curl -fs -m 2 http://127.0.0.1:${PORT:-4747}/healthz >/dev/null 2>&1 && { echo "✓ running from $NEW"; echo "  old folder $OLD is untouched — delete it manually once you are happy."; exit 0; }; done
echo "✗ service did not come up; the old data is untouched (launchd plists were changed — see $PL)"; exit 1
