# 24h-Ahead Window Appearance Tracker — Design

**Date:** 2026-06-05
**Folder:** `24h_market/`
**Status:** Approved

## Purpose

Confirm/observe the "fill a fresh 24h-ahead window" strategy by detecting when
Polymarket lists a brand-new BTC up/down 5-minute window at the ~24h listing
frontier, and logging the UP/DOWN prices at the moment of appearance — to both
terminal and file. There is **no trading**; this is a read-only monitor.

## Background (verified against live API on 2026-06-05)

- Window slugs are deterministic: `btc-updown-5m-{unix_5min_floor}` (300s floor).
- Gamma `GET /markets/slug/{slug}` returns **200** for a listed window, **404**
  beyond the listing frontier.
- The listing frontier sits **~23.8h ahead** of now. As wall-clock advances, a
  new window is listed at the far edge roughly every 5 minutes.
- The public CLOB endpoint `GET https://clob.polymarket.com/book?token_id={id}`
  returns level-2 `bids`/`asks` with **no auth**. Arrays are sorted ascending,
  so the **best bid is the last element of `bids`** and the **best ask is the
  last element of `asks`**. A brand-new window typically has an empty book.
- Gamma quirk: `clobTokenIds` and `outcomePrices` come back as JSON-encoded
  strings; parse with `json.loads` when the field is a string.

## Discovery algorithm

Maintain `frontier_ts` = the furthest-out window currently known to be listed.

1. **Cold start:** scan forward from the current 5-minute window in 300s steps
   (bounded async concurrency) until `MISS_TOLERANCE` consecutive 404s mark the
   edge. Record `frontier_ts`. These pre-existing windows are logged once as a
   `baseline` summary (count + edge), **not** as `new` events.
2. **Each poll** (`POLL_INTERVAL`, default 30s): probe forward from
   `frontier_ts + 300` until `MISS_TOLERANCE` consecutive 404s. Every window
   that newly returns 200 is a **NEW WINDOW** event. Advance `frontier_ts`.

Each window is logged **exactly once**, on first appearance. (No periodic
re-poll of already-seen windows.)

## Per-new-window data logged

- `slug`, window start time (UTC ISO) and hours-ahead of discovery
- discovery timestamp (UTC ISO)
- Gamma `outcomePrices` → `up_price`, `down_price`
- CLOB best bid / best ask + sizes for **both** UP and DOWN tokens; an empty
  book side is shown explicitly (`—`)

## Components — single self-contained file `24h_market/track.py`

No cross-folder imports (keeps the folder runnable on its own; reuses concepts
from `api.py`/`models.py`, not the modules).

- `window_ts(ts)` / `slug_for(ts)` — 5-minute floor + slug formula
- `gamma_market(client, slug)` — fetch a window → `{tokens, outcome_prices}` or
  `None` on 404/non-200
- `clob_book(client, token_id)` — public `/book` → `{best_bid, bid_size,
  best_ask, ask_size, n_bids, n_asks}` (all `None`/0 if empty)
- `find_frontier(client, start_ts)` — forward async probe to the listing edge,
  returns `(frontier_ts, newly_listed_slugs)`
- `log_event(...)` — dual sink via `logging`: terminal (StreamHandler) + file
  (FileHandler), human-readable; **plus** append-only `events.jsonl`
- `main()` — async poll loop with graceful Ctrl-C / SIGTERM

## Output

`24h_market/logs/`:
- `tracker-YYYYMMDD.log` — human-readable, mirrors terminal output
- `events.jsonl` — one structured JSON record per discovery (for later analysis)

## Configuration (env vars, with CLI flag equivalents)

| Var | Default | Meaning |
|-----|---------|---------|
| `POLL_INTERVAL` | `30` | seconds between frontier probes |
| `MISS_TOLERANCE` | `3` | consecutive 404s that mark the listing edge |
| `MAX_SCAN_AHEAD_H` | `30` | safety cap on forward probing (hours) |
| `LOG_DIR` | `24h_market/logs` | output directory |

## Dependencies

`httpx` (already in `requirements.txt`). Standard library otherwise
(`asyncio`, `logging`, `json`, `datetime`, `argparse`).

## Out of scope

- Placing/cancelling orders (read-only).
- Re-polling already-discovered windows over time.
- Frontend/UI integration.
