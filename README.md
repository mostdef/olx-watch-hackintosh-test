# OLX Sonar

> The product is called **OLX Sonar** (renamed from "olx-watch"). Technical names deliberately stay as before so the running setup keeps working: the repo and folders (`olx-watch*`), branches, the data folders, the launchd labels (`local.olx-watch…`), `OLX_WATCH_*` variables, the package name, the user-agent and the Tailscale address.

Local OLX.PL price archiver and dashboard. Tracks searches for things you want to buy, archives every offer
(with photos and full price history), and graphs prices — **only for offers you approved**.
No notifications, no cloud, no accounts: everything lives in `./data` on your Mac.

## Run it

Requires Node ≥ 22.13 (uses the built-in `node:sqlite`).

```sh
npm install
npm start            # http://localhost:4747   (PORT=… to change)
```

First start creates `data/olx-watch.db` and seeds the tracked items (Honda XR600R, Honda NX650 Dominator, Honda NX500,
Line 6 Helix LT, Helix Floor, Xbox Series X, Fender Princeton Reverb '65 and '68, Rolex Explorer II — all separate items).
New seed entries added by later versions are inserted with `npm run seed` (idempotent; never re-adds items you deleted unless you run it).
The server scans every enabled item automatically when the last successful pass is older than 6 h
(first scan ~15 s after start). You can also press **Scan all now** in the UI, or run it from the shell:

```sh
npm run scrape        # all items, then exit        (npm run scrape -- 3  → just item id 3)
npm test              # parser fixtures + approval / price-history / stats logic
npm run typecheck
```

Keep it running in a terminal (or `launchd`/`pm2`) to get the "roughly hourly" schedule; stopping it just pauses scanning.

| env var | default | |
|---|---|---|
| `BASE_URL` | `http://localhost:PORT` | public address used in digest links |
| `PORT` | 4747 | UI port (binds 127.0.0.1 only) |
| `OLX_WATCH_INTERVAL_HOURS` | 1 | scheduler base interval; the actual gap is randomised ±1/3 around it each pass, so traffic doesn't land on a fixed clock |
| `OLX_WATCH_SCHEDULE` | on | `off` disables the scheduler |
| `OLX_WATCH_DELAY_MS` | 3000 | min delay between OLX page requests (+40 % jitter) |
| `OLX_WATCH_CACHE_MIN` | 20 | listing-page cache TTL |
| `OLX_WATCH_DATA` / `OLX_WATCH_DB` | `data` / `data/olx-watch.db` | storage locations |

### Preview with synthetic data
`OLX_WATCH_DB=data/demo.db npm run seed:demo && OLX_WATCH_DB=data/demo.db OLX_WATCH_SCHEDULE=off npm start`
fills a throw-away DB with 100 days of **fake** history (offers titled `[DEMO]`) to see populated graphs. It refuses to write to the real DB.

> **Rolex Explorer II — verify authenticity yourself before buying.** High-value watches are heavily counterfeited and scammed on OLX.
> The seeded search is deliberately tight (needs `rolex` + an Explorer II reference, price ≥ 10 000 zł, excludes straps/parts and
> replica/kopia/imitacja/fake wording), but no filter detects a good fake: get service papers, check serials, use a watchmaker/authenticator.

## Phone / remote access (Tailscale)
The server binds 127.0.0.1 only. To reach it from your phone, expose it inside your tailnet (never public): `tailscale serve --bg 4747`
(not `tailscale funnel`), then open `https://<machine>.<tailnet>.ts.net`. Undo with `tailscale serve --https=443 off`.

**Shared origin:** other things published on this hostname with `tailscale serve --set-path` (the ad-hoc `/exp-*` demos) share the app's origin. The service worker handles only the app's own paths and leaves the rest alone, but they still share cookies, local storage and caches, and their scripts can call the app's API. Give anything you don't fully trust its own port (`--https=8443`), which is a separate origin.

## Adding / editing a tracked item
**Track item** (dashboard) opens a 4-step flow, phone-friendly: 1 name + search words (or paste an OLX search link, which is parsed into query/category/city/price/condition) →
2 OLX category (browse the tree or search it; the tree is OLX's own category data, fetched once and cached 7 days in `data/categories.json`, with a bundled snapshot as offline fallback) →
3 filters (price range, condition, city + radius, must-contain / exclude terms with one-tap Polish chips per category, pages per scan) →
4 live preview (one OLX page, nothing stored: total count, first 12 results, how many your filters drop and why, the exact OLX URL). **Save** creates the item and immediately queues its opening-snapshot scan; photos follow in the background.
**Edit search** on an item page reuses the same form. The item page always shows the exact OLX search URL with an **Open on OLX** link.
- Notes: *condition* is applied by OLX Sonar to offers that state it (OLX's state parameter differs per category and breaks result pages where unsupported, so it is not put in the scan URL); city/radius use OLX's `/<city>/` path and `search[dist]`.
- Validation: name and search words required, duplicate names refused, min ≤ max price; a search with zero results warns but can be saved.
- **Changing the scope never deletes history.** Stored offers that fail the new terms/price/condition are flagged *out of scope* immediately; offers a changed query/category/city no longer returns are flagged by the next complete scan (instead of being marked "gone"). Flagged offers keep their data and price history, show in an **Out of scope** tab, and are excluded from graphs, stats, digests and the inbox until you re-approve them (or the search returns them again). Offers that sell between an edit and the next scan may be labelled out-of-scope rather than gone.

## Operations: logs, health, watchdog
- `data/server.log` is JSON lines with timestamps: `boot`, `listening` (with boot time), `slow request` (> 1 s), `event loop stalled` (> 1 s), housekeeping results, `shutdown`, and `fatal` on `uncaughtException`/`unhandledRejection` (the process then exits and launchd restarts it).
- `GET /healthz` (cheap): uptime, pid, RSS, event-loop lag (now / p99 / max over ~60 s), photo + thumbnail queue sizes, running scans and the last scan, mail status, request counters.
- Requests have a 25 s ceiling (503) and the HTTP server has header/request timeouts.
- Startup answers immediately; photo repair (incremental, yielding, never deletes orphans or mass-resets) and thumbnail backfill run afterwards in small batches; thumbnail generation is capped at 2 at a time; scans yield between pages.
- **Watchdog** `scripts/watchdog.mjs` (launchd agent `local.olx-watch.watchdog`, every 60 s): probes `/healthz`; after 3 bad checks in a row (no answer, HTTP error, or loop lag > 5 s) it runs `launchctl kickstart -k gui/<uid>/local.olx-watch`, 2 min cooldown. Actions are logged to `data/watchdog.log`. Stop it with `launchctl bootout gui/$(id -u)/local.olx-watch.watchdog`.
- `npm run loadtest -- http://localhost:PORT 45` runs a phone-like load (use a *copy* of the data dir on another port, never the production instance).

## Install on the iPhone (PWA) + badge + push
Open the tailnet URL in **Safari → Share → Add to Home Screen**, then open OLX Sonar from the new icon. In **Settings → Enable notifications** (must be a tap inside the installed app) and allow.
The icon badge = number of offers waiting for review (the Inbox number); it refreshes when the app opens/gets focus, after each approve/reject, and — with notifications on — when a push arrives while the app is closed.
Push (Web Push, iOS 16.4+): `npm run push:keys` writes `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`VAPID_SUBJECT` to `.env` (never printed), restart; subscriptions live in SQLite and dead ones (404/410) are pruned. Alerts use the **same batching, mute and throttle rules as email** (one push per item per scan; opening-snapshot and rejected offers never notify); optional daily digest push with `PUSH_DIGEST=1`. Every push shows a notification (iOS requirement); tapping it opens the item's pending list.
The service worker is optional: the app renders without it (`/sw.js?kill` or `SW_KILL=1` serves a worker that removes itself and its caches; `?nosw=1` on the page does the same locally). `/diag.html` is a connection test page (downloads 5 KB … 1 MB payloads with timings) for debugging a flaky phone path. `npm run pwa:check` verifies manifest/worker/offline/stall behaviour in headless Chrome.

## Slow or stalled connections (request deadlines, error states)
Every API call from the UI has a deadline (reads 12 s with one automatic retry, writes 20 s, never repeated automatically; override for tests with `localStorage olxw.apicfg = {"read":ms,"write":ms}`) and typed failures (`timeout` / `offline` / `http`). A view that cannot load ends in an error state that names the failure and has **Retry** (never an endless skeleton); a pill "Waiting for your Mac…" appears while a request has been pending for 4 s. Queued decisions time out and are retried, never dropped while offline.
**Settings** draws its frame without any request, shows the last known server data at once, and fills from ONE request (`GET /api/settings/summary`: mail, badge, archive + backup, push, counts check; each part is computed independently and a failing part is `{ error }`); every panel has its own Retry. `npm run e2e:stall` (part of `scripts/release.sh`) hangs / 500s / disconnects the API under every main view and asserts the error state, the kind, and recovery after Retry.

## Instant open from saved data, keep-warm, and the phone-path model
- **Every view paints at once from what this phone saw last** (zero network), then the same reads are fetched live in parallel and the view is redrawn only if something changed: silently if you have not touched the page yet, otherwise through a pill "New data — tap to update". While saved data is shown and the link is slow the pill says "Updating…"; if the refresh fails: "No connection to your Mac — saved 5 min ago · Retry" (the saved view stays usable; decisions are queued). Store: a small LRU in `localStorage` (`olxw.d:*`, ≤ 1.2 MB, answers of read-only GETs).
- **Counts cannot go stale silently**: saved answers older than the last change made on this phone (decision, move, edit) are never used for the instant paint, so a card you rejected cannot come back; after the decision queue has synced, the dashboard / inbox / current view are refetched in the background so the next open is instant again. Offline, even those older answers are shown (with the pill) rather than an error.
- **The service worker only serves the app files and thumbnails.** Data requests never pass through it (no hidden stale answers, no extra hop). Its install is all-or-nothing for the files the app needs to start: if one download fails on a bad link the old version stays in charge and the update is retried, instead of leaving a half-filled snapshot that makes every open fetch `app.js` over the network.
- **Keep-warm**: while the app is visible a tiny request every 25 s keeps the tunnel awake (after about a minute of silence the path falls back to the relay and the WireGuard session is dropped; the next request then pays for the wake-up), and one is sent the moment the app returns to the foreground. Never while hidden.
- **Loader**: progress after 5 s, Retry from 12 s, never an automatic reload (that discarded a slow but progressing load).
- **Phone-path model** (`scripts/lib/netmodel.mjs`, user space, no root): a TCP-level tunnel model (round trip, jitter, loss as retransmission delay, shared bandwidth, **idle stall** of the first packet after silence, then a **relay phase** with a higher round trip) in front of a local TLS + HTTP/2 proxy that plays the role of `tailscale serve`. `npm run coldstart` opens the app through it and reports the same milestones the real phone reports (shell paint, app script, first content, fresh data, first photo) for: first visit, warm open, cold open after idle, resume after idle, approve tap. `--check` enforces: warm content < 1 s, cold-after-idle content < 4 s, approve < 400 ms.

## Load telemetry and the A/B network test (diagnosis of "slow on mobile data")
- **What the phone reports** (timings only: paths without query strings, sizes, protocol; no titles or offer data): an inline script in `index.html` (it works even when no other file arrives) posts to `POST /api/timing` after the first view is on screen (`load`), when the app script has not started after 6 s (`stuck`), when the installed app is resumed after ≥ 30 s in the background (`resume`, with the first requests after the gap), and when it is left (`hide`). A beacon that could not be delivered is kept in localStorage and sent on the next open (`late`). Content: Navigation + Resource Timing (dns / connect / tls / wait / download, transfer size, protocol, worker start), paint, main-thread gaps, milestones (`app` script started, first `api` answer, first `content`, first `photo`), the idle time before this open, and what the service worker did per request (cache / network / fallback, ms; `sw.js` keeps a small log).
- **What the Mac adds**: the path the phone is on at that moment, from a read-only `tailscale status --json` (class only: `lan` / `wan4|6` / `relay`, relay region, age of the last WireGuard handshake), and a per-request log for every request that does not come from the Mac itself (`request_timing`: arrival time, handler ms, ms until flushed, bytes, connection, gap since the previous request).
- **Where**: SQLite tables `client_timing` (last ~800) and `request_timing` (last ~8000); `GET /api/timing/summary` (front door × path × cold/warm × worker; cold = first open after ≥ 5 min idle), `/api/timing/recent?n=&kind=&full`, `/api/timing/requests?since=&until=`; Settings → **Speed diagnosis** shows the summary and has the Wi-Fi / Mobile data label (a fallback when the Mac cannot tell).
- **A/B front doors** (`src/diaglite.ts`, diagnosis only): a plain-HTTP/1.1 listener bound **only to the Mac's Tailscale address** (port 4748) forwards to the app, so the identical app and `/diag.html` can be loaded as (a) `https://<mac>.<tailnet>.ts.net` (tailscale serve: TLS + HTTP/2 + MagicDNS), (b) `http://100.x.y.z:4748` (no TLS, no HTTP/2, no DNS), (c) `http://<mac>:4748` (MagicDNS, no TLS). It switches itself off after `DIAG_UNTIL` in that file; `OLX_WATCH_DIAG_LISTENER=0` disables it now, `=1` forces it on.
- **`/diag.html`** (never served by the service worker): idle-aware page load split, 12 sequential tiny requests (first vs warm), downloads 1/2/4/8/16/32/128 KB and 1 MB, 20 parallel requests, 100 KB upload, then the first request after 10 / 30 / 60 s of silence — each with dns / connect / tls / wait splits. Results are stored as `kind=diag` rows and can be copied as text.
- `npm run telemetry:check` (part of `scripts/release.sh`) verifies all of this end to end in headless Chrome.

## Development vs production
Production runs from a separate git worktree (`~/olx-watch-release`, branch `release`) so half-finished edits are never live. Develop here (`npm run dev` serves a demo-data copy on :4800), commit, then `scripts/release.sh`: typecheck + tests → fast-forward `release` → restart → health check → automatic rollback if unhealthy. Data (`data/`) and `.env` stay in the dev tree and are shared by path.

**Throw-away copies are removed.** Scripts and tests get their directories from `scripts/lib/tmprun.mjs` (`makeDevData` uses it): removed on every exit, including a thrown error, Ctrl-C and SIGTERM, with the test server and headless Chrome killed first; one fixed folder per script (`$TMPDIR/olxw-run-<script>`), so after a SIGKILL at most one stays and the next run clears it. Use it for any new script instead of `mkdtemp`. `scripts/check-temp.mjs` (run at the end of every release, passed or failed) warns about leftovers and deletes nothing. `release.sh` refuses to start while a gate port is in use (an orphaned test server would otherwise be tested instead of the new build).

## Review flow: Inbox grid, swipe deck, pull-to-refresh
Inbox = grid of categories (pending count + stack preview, sorted by count, plus *All*); *List view* keeps the classic lists. A category opens a full-screen **deck**: one card at a time (current + next 2 in the DOM, only the next card's first photo is prefetched, ≤3 photos decoded per card). Gestures (thresholds in `public/gesture.js`, overridable via `localStorage olxw.deckcfg`): drag the **info area** → right approve, left reject, up move; drag the **photo** (or tap its left/right third) to flip photos — a photo gesture never decides; tap the photo → full-screen viewer (swipe, pinch/double-tap zoom), tap info → details. Buttons ✕ ↺ ↑ ✓ and keyboard (←/→/↑, Backspace/Z undo) always work; 10-step undo; decisions are optimistic and queued (persisted, ordered, retried, "n syncing"). ⋯ = sort (newest/cheapest/biggest drop) and bulk reject (year unknown / no price / below / above X zł, one undo for the batch). **Pull down** at the top of Inbox/item lists refetches in place (never inside the deck); ↻ in the sticky bar does the same. Item pages have one merged sticky bar (item · tab · count, jump menu, range chip, scan, refresh) that slides in when the big title scrolls away. Real-iPhone gesture feel is untested (no device here): tune the thresholds.

## Data home, archive, export, backups
- **Data home** (outside any worktree): `~/olx-watch-data` — `olx-watch.db`, `photos/`, `thumbs/`, `cache/`, `archive/`, `server.log`, and `.env` (chmod 600; the release checkout's `.env` is a symlink to it). launchd sets `OLX_WATCH_DATA` to it; dev, tests and the e2e/perf scripts never use it directly (tests use temp dirs; scripts build a throw-away copy with hard-linked photos). `scripts/migrate-data-home.sh` did the move (copy + checksum verification; the old `data/` folder inside the workspace is left as a safety copy — delete it yourself once you are happy).
- **Approval archive**: the moment an offer is approved (and for everything approved before, at startup) the app saves, under `archive/<offer id>/`: every photo at **original resolution** (`photos/N.jpg`; OLX serves up to 3008 px, the list thumbnails are only 864 px), `offer.json` (all we know: text, params, seller, URL, every price observation, first/last seen, year, item links, moves) and the raw listing page (`page.html.gz`). Failures retry with backoff (5 min, 30 min, 2 h, 6 h, 24 h) and show as "archive incomplete". Photos/JSON of approved offers are protected: repair, orphan cleanup, thumbnail pruning and every delete helper refuse to touch them (`assertDeletable`, tested). Rejected/pending offers keep the old thumbnail-only behaviour.
- **Archive page** (bottom tab / top nav): all approved offers across items — also ones gone from OLX — filter by item and state, search, sort (newest, price, last price, biggest drop); the offer page works fully from the local copy (originals gallery, description, price graph, "saved copy" label, link to the possibly dead original).
- **Export**: Settings → *Export all approved offers*, or `npm run export [-- <itemId>] [-- --zip]` → `~/Documents/olx-watch-exports/olx-watch-<scope>-<time>/` with `index.html` (opens by double click, no server), `data.js/json`, `offers.csv`, `photos/`.
- **Backups** (second folder `~/olx-watch-backups`): every night at 03:15 — `db/` SQLite snapshots via `VACUUM INTO` (14 daily kept), `weekly/` (8 kept), `files/archive` + `files/photos` as an append-only incremental mirror (only new files are copied; APFS clones). Status in Settings and `/healthz`. `npm run backup` runs one now. **Restore:** `npm run restore -- ~/olx-watch-backups --to <empty data dir>` (add `--force` to replace an existing DB; the old one is kept as `.pre-restore-*`). `.env` is not backed up (secrets). Add `~/olx-watch-data` and `~/olx-watch-backups` to your own backup (Time Machine / iCloud) if you want them off this Mac too.

## New list from the Move sheet, sorting, and the pending-count rule

- **+ New list…** (pinned at the top of the Move sheet on cards, in the deck and on the offer page): name is prefilled from the offer title (first 2–4 meaningful words), search words from the name, category from the offer's own OLX category (offers get it on their next scan; until then "Any category" with **Change**). "More filters" is collapsed. **Create list and move** creates the item and moves the offer in one atomic request (`POST /api/items/:id/offers/:oid/move-new`, nothing is half-created if the move fails), queues the opening-snapshot scan and shows a toast with **Undo** (reverts only the move) and **Open list**. **Create and edit search…** opens the new item's edit form instead. Offline or validation errors keep the sheet open.
- **Sorting**: one tap on the sort control (item tabs, Inbox list, Archive, deck tools) opens a sheet: newest, oldest, price low/high, biggest price drop, latest price change, year (only for items with the year filter, unknown last), biggest discount vs the approved median, title A–Z. Missing values always sort last; ties break deterministically so pages never repeat or skip. The choice is remembered per item and tab on this device (localStorage, in-memory fallback) with a reset button. Server: `sort=` whitelist shared with the client (`public/sorts.js`), unknown values fall back to newest, ETag differs per sort.
- **Pending rule (single definition, `PENDING_SQL` in `src/core/alerts.ts`)**: pending = status `pending` **and** in scope. Out-of-scope offers are not counted (the dashboard tile says "N out of scope not counted"); gone offers are still counted until decided; a moved offer counts once, in its new list; opening-snapshot offers count normally. Dashboard tile, tab/app-icon badge, Inbox, item chip/KPI/tabs, jump menu and digest all use it. `GET /api/counts-check` compares every one with a direct SQL count; Settings → diagnostics shows "counts: consistent: yes".
- **Dashboard tile tap**: a tap anywhere on a tile opens its item. Links and buttons inside it keep their own behaviour; Edit order mode, scrolling and the release after a drag never navigate.

## Make / model / more attributes (wizard step 3)

Verified on live OLX: for cars the **make is a sub-category** (Land Rover = `motoryzacja/samochody/landrover`, picked in step 2); the **model** and other enum attributes (brand for motorcycles = `mark`, body type, fuel, gearbox, drive) are server-side filters `search[filter_enum_<key>][n]=<value>`, with values that exist **per category** (read from that category's own page, cached 14 days in `data/attrs/`). OLX has **no generation attribute**: generations are local presets that set the year range (`src/olx/generations.ts`; Discovery I–5, Defender). Items store `attr_filters` (JSON), `attr_unknown_ok` and `generation`. Default = OLX filters on its side (fast, exact; offers without the value are not returned); the checkbox "Also include offers where OLX has no value" scans without the filter and filters locally (OLX's own value from the ad first, then the title, longest model name wins, "Pozostałe" buckets and bare numbers never match). Changing these is a scope change: stored offers that no longer match go to Out of scope (never deleted) and the item re-scans. Preview, the item's filter summary and the exact OLX URL all include the attributes.

## Autopilot (per item, off by default)

Turn it on in the item's edit form or with the switch on the item page. New offers from later scans that **clearly** match are approved automatically (`src/core/autopilot.ts`, `clearlyQualifies`); everything else waits in Pending.

- Search words all in the title (whole words, or the phrase run together), every "must contain" group in the title, no excluded word.
- Price known, in PLN, inside your range, between half and twice the median of offers **you** approved (needs 5). An item with neither a minimum price nor 5 own approvals approves nothing.
- Year filter: a known year from OLX (a title-read year only with "include unknown year"). Attribute filters: OLX's own value (title-read only with "include unknown"). Condition filter: stated.
- Held: wanted/swap/damaged/box-only wording, parts/accessory/game words (unless the item is about them), "X/S" combos, and the exact title of a listing you already rejected.
- Never: the opening snapshot, the first scan after a search edit, the existing backlog (there is an explicit "Also auto-approve N pending…" action with a list and Undo), moved or out-of-scope offers.
- Flood rail: more than 10 qualifying offers in one scan (`OLX_WATCH_AUTOPILOT_MAX`) pauses autopilot for the item until you resume it; the rest stays pending.
- Auto-approved offers are marked, listed in the item's "Auto-approved" tab and under the Inbox categories (never counted as pending), still reported in push/email alerts and the digest, and every decision is in the item's Decision log (CSV export).
- The rule reads titles and structured fields only: it cannot see problems written only in the description or visible only in photos. `scripts/autopilot-audit.mjs` (run on a copy of the data) shows how many of your past rejects it would have approved.

## "Can't reach your Mac": connectivity monitor and "what happened at HH:MM"

`scripts/monitor.mjs` runs as its own launchd agent (`local.olx-watch.monitor`) and writes one line every 10 s: `/healthz` on localhost, the server through the tailnet URL (DNS/TCP/TLS timings, new connection each time), what Tailscale says about the phone (direct/relay, handshake age, bytes, online), a `tailscale ping` of the phone while it is in use (at most every 30 s), the Mac's power state and wake events, load and top process, the app's RSS and event-loop lag, and how long ago the phone's last request arrived. It opens no port and changes nothing. Lines with warnings start with `!!` (`FLAGS=`); changes of the warnings are also collected in `events.log`. Files: `~/olx-watch-data/monitor/` (one per day, 3 days kept, size-capped).

```sh
cd ~/olx-watch-release
node scripts/whathappened.mjs 11:52                      # today, ±5 min: summary + samples + phone requests + server/watchdog logs + sleep/wake
node scripts/whathappened.mjs 11:52 --window 15          # wider
node scripts/whathappened.mjs 11:52 --date yesterday     # or --date 2026-11-25
node scripts/whathappened.mjs 11:52 --flags-only         # only the warnings
grep '^!!' ~/olx-watch-data/monitor/events.log | tail    # recent warning changes
tail -f ~/olx-watch-data/monitor/monitor-$(date +%F).log # live
scripts/monitor-setup.sh status | restart | install | uninstall
```

Limits: the tailnet probe runs on the Mac, so it tests MagicDNS + `tailscale serve` + the app, not the radio path to the phone (use the phone fields, ping and "last request" for that). While the Mac sleeps nothing runs; that shows up as `GAP`/`WOKE_FROM_SLEEP` afterwards. The probe requests `/api/timing` (a 404) on purpose: the app does not add that path to its bounded phone request log.

## Live scan log

On the Dashboard the log is **embedded under "Scan all now"** (260 px, scrolls inside; hidden until a scan runs, appears by itself for scheduled or item-page scans, keeps the last summary until you leave, dismiss it, or another scan starts; ⤢ opens it full screen). It holds one `GET /api/scan/stream?wait=1` request while the Dashboard is visible. An item's "Scan now" opens the full-screen terminal panel. Both follow the scan: item, page N of M with running counts ("N found, M match your filters, K new": found is everything OLX returned; "new" means the same as in the item's final line), the result of each item (ok / partial with the page-cap sentence / failed with the OLX error), and a summary. Closing it does not stop anything; tapping the button again (or opening it during a scheduled scan) re-attaches to the same run. `GET /api/scan/stream` is Server-Sent Events: it replays the current (or last) run and resumes after `Last-Event-ID`; `GET /api/scan/status` says whether a scan is running. The log is in memory only (lost on restart). `scripts/e2e-scan.mjs` tests it against a scripted fake OLX (`OLX_WATCH_FAKE_OLX=1`, test servers only).

## Bottom sheets

Every sheet (Move, New list, sort, jump menu, bulk preview, logs) is the one `openSheet` component with a grab handle (`public/sheetdrag.js`): drag the handle or header down, or drag inside the content when it is already scrolled to its top, and release past about 110 px or with a flick to dismiss; otherwise it springs back. A list that is not at its top just scrolls. While a text field is focused only the handle/header drag (the keyboard is put away). X, the dimmed backdrop and Esc still close; reduced motion skips the animation.

## Photos & phone performance
Lists never load full-size photos: every stored photo gets a ~480 px JPEG thumbnail (`data/thumbs/`, created when the photo is stored, backfilled at startup, or on first request via `/thumbs/<offer>/<n>.jpg`);
cards use lazy-loaded, explicitly sized `<img>` tags; only the offer page gallery loads originals (current photo + the next one). Photos and thumbnails are served `immutable`.
Lists are paginated (24 cards per item tab, 12 or fewer per item in the inbox, "Show more"), the inbox caps its initial DOM across items, and cards use `content-visibility:auto`. Wizard previews use OLX's small `;s=480x360` variants.
Photo downloads are validated (content type + magic bytes), and startup repairs any non-image files and orphan folders (offers are re-queued for download). `npm run photos:repair` does that on demand.
**Budget check:** `npm run perf:check` loads dashboard / inbox / item tabs / offer page / wizard in headless Chrome with iPhone emulation and fails if a page exceeds 4000 DOM nodes, 80 images, 6 MB transferred or ~120 MB decoded image memory (needs Google Chrome).

## Year of production (motorcycles)
Categories with OLX's year filter (currently Motoryzacja › Motocykle i Skutery and sub-categories; see `src/olx/capabilities.ts` to enable others) get **Year of production from / to** in step 3. OLX's real parameter is `search[filter_float_year:from]` / `search[filter_float_year:to]` (verified on live motorcycle searches); it hides offers that lack the attribute, so the scan sends it to OLX only when *Include offers with unknown year* is off — otherwise the range is applied locally. The year is read from OLX's "Rok produkcji" attribute, then the title (1996, 96r., '96, rocznik 96; never model numbers, cc, mileage or prices), then an explicit "rok produkcji/rocznik" statement in the description, and stored on the offer with its source. Unknown-year offers are kept with a "year ?" chip unless the toggle is off. Editing the range never deletes anything: offers outside it move to **Out of scope** until re-approved.

## Opening snapshot
History starts at each item's **first scan** — that pass is its *opening snapshot* (stored as `items.baseline_at`; marked on the charts and in
the offer price table). Every offer found then is archived with its price; once you approve offers, the item page shows a box/strip plot of
their prices at the opening snapshot vs. the latest scan, and the trend line continues from there. Items that were never scanned are scanned
automatically by the scheduler (~15 s after start); photos download in a background queue afterwards (`photos downloading` in the status bar), so the baseline lands fast.

**First full scan:** just keep the server running (it scans all unscanned items by itself), or press **Scan all now**, or `npm run scrape` (all items, waits for photos).

## Email (Resend): daily digest + new-offer alerts
Mail is **off until configured**. Steps:
1. In Resend: create an API key (Sending access) and, for real delivery, verify a sending domain. Without a domain you can only use the test
   sender `onboarding@resend.dev`, which delivers only to your own Resend account email.
2. Edit `.env` (gitignored; copy of `.env.example`): fill `RESEND_API_KEY`, `MAIL_FROM`, `MAIL_TO` (comma-separate several). Optional: `BASE_URL`, `DIGEST_TIME` (default 08:00),
   `DIGEST_TZ` (Europe/Warsaw), `DIGEST_SEND_EMPTY=1`, `ALERTS_ENABLED=0`, `ALERT_THROTTLE_MIN` (60).
3. `npm run mail:test` sends one test email; `npm run mail:preview [sinceISO]` writes `data/digest-preview.html` without sending.
4. Restart the server (`launchctl kickstart -k gui/$(id -u)/local.olx-watch`).

- **Daily digest**: once per local day at/after `DIGEST_TIME`, covering everything since the previous digest (new offers, price changes, gone offers, pending counts, grouped per item). Skipped entirely when nothing happened (or a short "nothing new" if `DIGEST_SEND_EMPTY=1`). If the Mac was asleep at 08:00 it is sent on wake-up the same day.
- **New-offer alerts**: after each scan, **one** batched email per item that has new *pending* offers (photo, title, price, link to the offer page). Never for rejected offers or the opening snapshot. Max one alert per item per `ALERT_THROTTLE_MIN`; offers held back by the throttle go out with the next alert. Mute an item via **Edit search → Mute new-offer email alerts**; `ALERTS_ENABLED=0` mutes all. Muted/disabled periods are not back-filled when re-enabled.
- **Reliability**: every mail is recorded in the `mail_log` table (window covered, status, attempts, Resend id). Restarts never double-send (one digest per day key; alerts use a window cursor; Resend idempotency key per mail). Transient failures (network, 429, 5xx) retry after 1, 5, 30, 120 min (5 attempts); auth/validation errors fail at once and their offers are re-included in the next mail. The status bar shows `✉ digest sent 3 h ago`, `✉ retrying`, or `✉ last alert FAILED`.
- The API key and recipient addresses are never logged, shown in the UI or stored in error text (they are redacted).

## Machine-readable endpoints
Same port, local/tailnet only. `since` is ISO 8601 (default: last 24 h). Rejected offers are never reported; opening-snapshot offers are not "new".
- `GET /api/digest?since=…[&item=ID]` — per item: `new_offers`, `price_changes` (old → new, %), `removed`, `pending_review`; plus `totals`. Each offer has `url` (OLX), `app_url`, `photo_url` (local, served by the app), `photo_remote_url` (OLX CDN).
- `GET /api/new?since=…` — flat list of new offers with `item_name`.
- `GET /api/digest.html?since=…[&hide_empty=1]` — ready-to-send, inline-styled, email-safe HTML (photos use the OLX CDN so they show in mail clients outside the tailnet; links use `BASE_URL`).
- Set `BASE_URL=https://<machine>.<tailnet>.ts.net` (no trailing slash) in the server's environment for the links; default `http://localhost:PORT`.

## How it works

- **Tracked item** = name + OLX search (query, optional category path, price range, extra URL params, or a pasted full search URL)
  + optional `must contain` / `must NOT contain` terms. OLX search is fuzzy (a nonsense query still returns 70 results), so these
  terms are applied to title+description before an offer reaches your inbox. Everything is editable via **Edit search**.
- **Scan** (`src/scraper.ts`): fetches up to `max pages` (default 4 × 40) of the public listing HTML, newest first, parses the JSON state OLX
  embeds in the page (price, location, seller type, full description, all photo URLs), upserts offers, appends one `price_history` row per
  observation, downloads photos of new offers to `data/photos/<offerId>/`.
- **Removed/sold**: an offer not found in a *complete* pass (all result pages fetched) is marked gone; if it reappears the flag clears.
  If the result set exceeds the page cap the run is marked `partial` and removal detection is skipped (to avoid false "sold"s).
- **Approval**: new offers are `pending` per item. Approve / reject / reset any time (also in bulk). Rejected offers are remembered and
  never return to pending. Charts, stats and the price-change feed use approved offers only, retroactively over their whole history.
  Decisions are per item, so an offer matching two items is judged separately for each.
- **Stats** per scan time: min / median / average over approved, live, PLN-priced offers (offers without a price or in another currency are archived but not graphed).
- **UI** (`public/`, no build step, hand-rolled SVG charts): Dashboard (cross-item trend, per-item cards, recent price changes, range switch 24h…All),
  Inbox (all pending), Item page (chart with min/median/avg + individual offer lines, tabs Pending/Approved/Rejected/Gone, scan log),
  Offer page (gallery, details, link to OLX, own price graph, decisions).

## OLX access: what was tried, and politeness

- `robots.txt` (checked 2026-11-23) disallows `/api/`, `?q=` and others but allows `/` and path-style searches like `/oferty/q-honda-xr600r/`.
  Those public HTML listing pages are what this tool uses (one request per 40 offers).
- The `Allow`-listed `https://www.olx.pl/api/v1/offers/` endpoint answers **HTTP 403** (CloudFront) to plain HTTP clients — tried with both a
  descriptive and a browser UA — so it is not used.
- The listing HTML answers 200 to the honest UA `olx-watch/0.1 (personal price tracker…)`; no browser impersonation, no captcha circumvention.
- Politeness: strictly sequential, ≥3 s (+jitter) between page requests, 20-minute page cache, ≤4 pages/item, scans only every 6 h,
  photos only for new offers (lighter 350 ms pacing against the image CDN).
- **Blocked detection**: HTTP 403/429/503 or a challenge page ⇒ the run is recorded as `blocked`, the dashboard shows a red banner and the status dot turns red,
  and the scheduler backs off 3 h. A page without the expected embedded data is reported as "layout changed".
- Caveat: OLX's terms of service may restrict automated collection; this is a low-rate personal tool — your call and your responsibility.
  If OLX changes its page structure, only `src/olx/parse.ts` needs updating (fixtures in `test/fixtures`; `scripts/make-fixture.mjs` trims a saved page).

## Layout
```
src/olx/{parse,search,client}.ts   page parsing, URL building + term filters, rate-limited cached HTTP
src/core/{ingest,stats,changes}.ts observation/approval logic, series maths, price-change feed
src/{scraper,scheduler,api,server,cli,seed,demo}.ts
public/                            index.html, app.js, chart.js, style.css
test/                              node:test suites + real OLX fixtures
```
