# olx·watch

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

Keep it running in a terminal (or `launchd`/`pm2`) to get the "few times a day" schedule; stopping it just pauses scanning.

| env var | default | |
|---|---|---|
| `BASE_URL` | `http://localhost:PORT` | public address used in digest links |
| `PORT` | 4747 | UI port (binds 127.0.0.1 only) |
| `OLX_WATCH_INTERVAL_HOURS` | 6 | scheduler interval |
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

## Opening snapshot
History starts at each item's **first scan** — that pass is its *opening snapshot* (stored as `items.baseline_at`; marked on the charts and in
the offer price table). Every offer found then is archived with its price; once you approve offers, the item page shows a box/strip plot of
their prices at the opening snapshot vs. the latest scan, and the trend line continues from there. Items that were never scanned are scanned
automatically by the scheduler (~15 s after start); photos download in a background queue afterwards (`photos downloading` in the status bar), so the baseline lands fast.

**First full scan:** just keep the server running (it scans all unscanned items by itself), or press **Scan all now**, or `npm run scrape` (all items, waits for photos).

## Machine-readable endpoints (no emails are sent by the app)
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
