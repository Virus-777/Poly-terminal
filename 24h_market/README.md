# 24h Market Tracker

Read-only monitor that detects when Polymarket lists a **brand-new BTC up/down
5-minute window** at the ~24h listing frontier, and logs the UP/DOWN prices at
the moment of appearance — to both terminal and file.

This confirms/observes the "fill a fresh 24h-ahead window" strategy: Polymarket
lists each 5-minute window ~24h in advance, so a new window appears at the far
edge roughly every 5 minutes. No orders are ever placed.

## Run

```bash
python 24h_market/track.py
# or tune the burst timing / edge sensitivity:
python 24h_market/track.py --burst-interval 0.25 --miss-tolerance 4
```

Requires `httpx` (already in the repo's `requirements.txt`). Stop with Ctrl-C.

## What it does

1. **Cold start** — scans forward from the current window to find the listing
   frontier (the furthest window currently listed). These are logged once as a
   baseline summary, not as "new".
2. **Boundary-aligned burst poll** — new windows list on each 5-minute
   wall-clock boundary, and the next slug is known in advance (`frontier + 300`).
   The tracker wakes up just before each boundary and probes that one slug every
   `--burst-interval` seconds until it goes live, so it's caught **within a
   fraction of a second** of listing (not up to a full poll-interval late). Each
   window is logged **once** as a NEW WINDOW with its Gamma `outcomePrices` and
   live CLOB best bid/ask for both sides, plus the measured detection lag.

## Output (`24h_market/logs/`)

- `tracker-YYYYMMDD.log` — human-readable, mirrors the terminal.
- `events.jsonl` — one structured JSON record per discovery, for later analysis.

Example terminal line:

```
NEW WINDOW btc-updown-5m-1780724400 | starts 2026-06-06 05:40:00Z (+23.82h) | gamma up=0.500 down=0.500
    UP   bid 0.500@288 / ask 0.510@495 (depth 40/34)
    DOWN bid 0.490@495 / ask 0.500@288 (depth 34/40)
    (detected 0.6s after the 2026-06-05 15:20:00Z boundary)
```

An empty book side is shown as `-` (the signal that no one has rested a bid yet).

## Options

| Flag | Env | Default | Meaning |
|------|-----|---------|---------|
| `--burst-lead` | `BURST_LEAD` | `2` | start burst-polling this many seconds before the boundary |
| `--burst-interval` | `BURST_INTERVAL` | `0.4` | seconds between burst probes of the expected slug |
| `--burst-max-wait` | `BURST_MAX_WAIT` | `45` | seconds after the boundary to keep bursting before re-scanning |
| `--miss-tolerance` | `MISS_TOLERANCE` | `3` | consecutive 404s that mark the edge |
| `--max-scan-ahead-h` | `MAX_SCAN_AHEAD_H` | `30` | safety cap on forward probing (hours) |
| `--log-dir` | `LOG_DIR` | `24h_market/logs` | output directory |

See `docs/superpowers/specs/2026-06-05-24h-market-tracker-design.md` for the
full design.
