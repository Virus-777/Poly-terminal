#!/usr/bin/env python3
"""
24h-ahead window appearance tracker for Polymarket BTC up/down 5-minute markets.

Detects when Polymarket lists a brand-new 5-minute window at the ~24h listing
frontier and logs the UP/DOWN prices at the moment of appearance — both the
Gamma `outcomePrices` and the live CLOB best bid/ask — to terminal and file.

This is a read-only monitor. It never places or cancels orders.

Usage:
    python 24h_market/track.py
    python 24h_market/track.py --poll-interval 15 --miss-tolerance 4

Verified facts (2026-06-05):
  - Window slugs are deterministic: btc-updown-5m-{unix_5min_floor}.
  - Gamma /markets/slug/{slug} -> 200 for a listed window, 404 beyond the edge.
  - The listing frontier sits ~24h ahead; a new window appears at the far edge
    roughly every 5 minutes as wall-clock advances.
  - CLOB GET /book?token_id={id} is public (no auth); bids/asks are sorted
    ascending, so best bid = bids[-1], best ask = asks[-1].
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import signal
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import httpx

# ── Endpoints ─────────────────────────────────────────────────────────────────
GAMMA_HOST = "https://gamma-api.polymarket.com"
CLOB_HOST = "https://clob.polymarket.com"

# ── Config (env defaults, overridable via CLI) ────────────────────────────────
DEFAULT_MISS_TOLERANCE = int(os.getenv("MISS_TOLERANCE", "3"))
DEFAULT_MAX_SCAN_AHEAD_H = float(os.getenv("MAX_SCAN_AHEAD_H", "30"))
DEFAULT_LOG_DIR = os.getenv("LOG_DIR", str(Path(__file__).resolve().parent / "logs"))

# New windows are listed on the 5-minute wall-clock boundary. We wake up just
# before each boundary and burst-poll the one slug we know is coming next, so we
# catch it within a fraction of a second of it going live (instead of up to one
# poll-interval late).
DEFAULT_BURST_LEAD = float(os.getenv("BURST_LEAD", "2"))        # start polling N s before the boundary
DEFAULT_BURST_INTERVAL = float(os.getenv("BURST_INTERVAL", "0.4"))  # delay between burst probes
DEFAULT_BURST_MAX_WAIT = float(os.getenv("BURST_MAX_WAIT", "45"))   # give up N s after the boundary, then re-scan

WINDOW_SECONDS = 300  # 5-minute windows
PROBE_CONCURRENCY = 10  # bounded fan-out for the cold-start frontier scan

log = logging.getLogger("24h_market")
_events_path: Optional[Path] = None  # set in setup_logging()


# ── Slug helpers ──────────────────────────────────────────────────────────────
def window_ts(ts: Optional[float] = None) -> int:
    """Floor a unix timestamp to its 5-minute window start."""
    return int((ts if ts is not None else time.time()) // WINDOW_SECONDS) * WINDOW_SECONDS


def slug_for(ts: int) -> str:
    return f"btc-updown-5m-{ts}"


def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%SZ")


# ── Polymarket reads ──────────────────────────────────────────────────────────
async def gamma_market(client: httpx.AsyncClient, slug: str) -> Optional[dict]:
    """
    Fetch a window by slug from Gamma. Returns a dict with tokens + outcome
    prices, or None if the window is not listed (404) / unparseable.
    """
    try:
        r = await client.get(f"{GAMMA_HOST}/markets/slug/{slug}", timeout=8)
        if r.status_code != 200:
            return None
        m = r.json()
        ids_raw = m.get("clobTokenIds", "[]")
        prices_raw = m.get("outcomePrices", '["0.5","0.5"]')
        ids = json.loads(ids_raw) if isinstance(ids_raw, str) else ids_raw
        prices = json.loads(prices_raw) if isinstance(prices_raw, str) else prices_raw
        if len(ids) < 2:
            return None
        return {
            "slug": slug,
            "condition_id": m.get("conditionId", ""),
            "up_token": str(ids[0]),
            "down_token": str(ids[1]),
            "up_price": float(prices[0]),
            "down_price": float(prices[1]),
        }
    except Exception:
        return None


async def clob_book(client: httpx.AsyncClient, token_id: str) -> dict:
    """
    Public CLOB order book for a token. Returns best bid/ask + sizes + depth.
    Bids/asks come back sorted ascending, so best bid = bids[-1], best ask =
    asks[-1]. Empty sides yield None.
    """
    empty = {"best_bid": None, "bid_size": None, "best_ask": None,
             "ask_size": None, "n_bids": 0, "n_asks": 0}
    try:
        r = await client.get(f"{CLOB_HOST}/book", params={"token_id": token_id}, timeout=8)
        if r.status_code != 200:
            return empty
        b = r.json()
        bids = b.get("bids") or []
        asks = b.get("asks") or []
        best_bid = bids[-1] if bids else None
        best_ask = asks[-1] if asks else None
        return {
            "best_bid": float(best_bid["price"]) if best_bid else None,
            "bid_size": float(best_bid["size"]) if best_bid else None,
            "best_ask": float(best_ask["price"]) if best_ask else None,
            "ask_size": float(best_ask["size"]) if best_ask else None,
            "n_bids": len(bids),
            "n_asks": len(asks),
        }
    except Exception:
        return empty


# ── Frontier discovery ────────────────────────────────────────────────────────
async def find_frontier(
    client: httpx.AsyncClient,
    start_ts: int,
    miss_tolerance: int,
    max_scan_ahead_h: float,
) -> tuple[int, list[int]]:
    """
    Probe forward from start_ts in 300s steps until `miss_tolerance` consecutive
    404s mark the listing edge. Returns (frontier_ts, newly_listed_ts_sorted).

    `frontier_ts` is the furthest window confirmed listed (or start_ts - 300 if
    start_ts itself is already past the edge). Probes are issued in bounded
    concurrent batches to keep the cold-start scan fast.
    """
    listed: list[int] = []
    consecutive_misses = 0
    ts = start_ts
    hard_cap_ts = window_ts(time.time()) + int(max_scan_ahead_h * 3600)
    sem = asyncio.Semaphore(PROBE_CONCURRENCY)

    async def probe(t: int) -> tuple[int, bool]:
        async with sem:
            m = await gamma_market(client, slug_for(t))
            return t, m is not None

    while consecutive_misses < miss_tolerance and ts <= hard_cap_ts:
        batch = [ts + i * WINDOW_SECONDS for i in range(PROBE_CONCURRENCY)]
        batch = [t for t in batch if t <= hard_cap_ts]
        if not batch:
            break
        results = dict(await asyncio.gather(*(probe(t) for t in batch)))
        for t in batch:
            if results[t]:
                listed.append(t)
                consecutive_misses = 0
            else:
                consecutive_misses += 1
                if consecutive_misses >= miss_tolerance:
                    break
        ts = batch[-1] + WINDOW_SECONDS

    frontier = max(listed) if listed else start_ts - WINDOW_SECONDS
    return frontier, sorted(listed)


# ── Logging / output ──────────────────────────────────────────────────────────
def setup_logging(log_dir: str) -> None:
    global _events_path
    d = Path(log_dir)
    d.mkdir(parents=True, exist_ok=True)
    day = datetime.now(timezone.utc).strftime("%Y%m%d")
    log_file = d / f"tracker-{day}.log"
    _events_path = d / "events.jsonl"

    log.setLevel(logging.INFO)
    log.handlers.clear()
    # Use UTC for the log prefix so it lines up with the Z-suffixed window times.
    fmt = logging.Formatter("%(asctime)sZ %(message)s", datefmt="%Y-%m-%d %H:%M:%S")
    fmt.converter = time.gmtime

    sh = logging.StreamHandler()
    sh.setFormatter(fmt)
    fh = logging.FileHandler(log_file, encoding="utf-8")
    fh.setFormatter(fmt)
    log.addHandler(sh)
    log.addHandler(fh)
    log.info("logging to terminal + %s  (events -> %s)", log_file, _events_path)


def _fmt_side(book: dict) -> str:
    bid = f"{book['best_bid']:.3f}@{book['bid_size']:.0f}" if book["best_bid"] is not None else "-"
    ask = f"{book['best_ask']:.3f}@{book['ask_size']:.0f}" if book["best_ask"] is not None else "-"
    return f"bid {bid} / ask {ask} (depth {book['n_bids']}/{book['n_asks']})"


def write_event(record: dict) -> None:
    """Append one structured record to events.jsonl for later analysis."""
    if _events_path is None:
        return
    try:
        with _events_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record) + "\n")
    except Exception as e:  # never let logging crash the loop
        log.warning("failed to write event jsonl: %s", e)


async def log_new_window(client: httpx.AsyncClient, ts: int, gamma: dict) -> None:
    """Fetch both books, then emit the human log line + the JSONL record."""
    now = time.time()
    up_book, down_book = await asyncio.gather(
        clob_book(client, gamma["up_token"]),
        clob_book(client, gamma["down_token"]),
    )
    hours_ahead = (ts - now) / 3600

    log.info(
        "NEW WINDOW %s | starts %s (+%.2fh) | gamma up=%.3f down=%.3f",
        gamma["slug"], iso(ts), hours_ahead, gamma["up_price"], gamma["down_price"],
    )
    log.info("    UP   %s", _fmt_side(up_book))
    log.info("    DOWN %s", _fmt_side(down_book))

    write_event({
        "event": "new_window",
        "discovered_at": iso(now),
        "discovered_at_unix": int(now),
        "window_start": iso(ts),
        "window_start_unix": ts,
        "hours_ahead": round(hours_ahead, 3),
        "slug": gamma["slug"],
        "condition_id": gamma["condition_id"],
        "gamma_up_price": gamma["up_price"],
        "gamma_down_price": gamma["down_price"],
        "up_token": gamma["up_token"],
        "down_token": gamma["down_token"],
        "up_book": up_book,
        "down_book": down_book,
    })


# ── Main loop ─────────────────────────────────────────────────────────────────
async def sleep_or_stop(stop: asyncio.Event, seconds: float) -> bool:
    """Sleep up to `seconds`. Returns True if a stop was requested meanwhile."""
    if seconds <= 0:
        return stop.is_set()
    try:
        await asyncio.wait_for(stop.wait(), timeout=seconds)
        return True
    except asyncio.TimeoutError:
        return False


async def sweep_forward(client: httpx.AsyncClient, frontier: int, args: argparse.Namespace) -> int:
    """Scan past `frontier`, log any newly-listed windows, return the new frontier."""
    nf, newly = await find_frontier(
        client, frontier + WINDOW_SECONDS, args.miss_tolerance, args.max_scan_ahead_h
    )
    for t in [t for t in newly if t > frontier]:
        g = await gamma_market(client, slug_for(t))
        if g:
            await log_new_window(client, t, g)
    return max(nf, frontier)


async def run(args: argparse.Namespace) -> None:
    setup_logging(args.log_dir)
    stop = asyncio.Event()

    def _request_stop(*_: object) -> None:
        log.info("shutdown requested - stopping after current cycle")
        stop.set()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _request_stop)
        except NotImplementedError:
            # Windows: SIGTERM not addable; SIGINT still raises KeyboardInterrupt.
            signal.signal(sig, lambda *_: _request_stop())

    async with httpx.AsyncClient(headers={"User-Agent": "24h-market-tracker"}) as client:
        # ── Cold start: establish the listing frontier as baseline ──
        cur = window_ts()
        log.info("cold-start scan from %s to find the listing frontier...", iso(cur))
        frontier, listed = await find_frontier(
            client, cur, args.miss_tolerance, args.max_scan_ahead_h
        )
        if listed:
            log.info(
                "baseline: %d windows already listed, frontier at %s (+%.2fh ahead). "
                "These are existing, not logged as new.",
                len(listed), iso(frontier), (frontier - time.time()) / 3600,
            )
        else:
            log.warning("baseline: no windows listed from %s - will retry forward", iso(cur))

        # ── Boundary-aligned burst poll ──
        # A new window lists on each 5-minute wall-clock boundary, and we already
        # know its slug (frontier + 300). So we wake just before the boundary and
        # hammer that one slug every BURST_INTERVAL until it goes live, catching
        # it within a fraction of a second instead of up to a poll-interval late.
        while not stop.is_set():
            try:
                expected_ts = frontier + WINDOW_SECONDS
                now = time.time()
                next_boundary = (int(now) // WINDOW_SECONDS + 1) * WINDOW_SECONDS

                # If the expected window is already overdue, skip the wait.
                if expected_ts <= window_ts(now):
                    wake_at = now
                else:
                    wake_at = next_boundary - args.burst_lead
                if await sleep_or_stop(stop, wake_at - now):
                    break

                # Burst-poll the one expected slug until it lists or we time out.
                deadline = next_boundary + args.burst_max_wait
                found = False
                while not stop.is_set() and time.time() <= deadline:
                    g = await gamma_market(client, slug_for(expected_ts))
                    if g:
                        lag = time.time() - next_boundary
                        await log_new_window(client, expected_ts, g)
                        log.info("    (detected %.1fs after the %s boundary)", lag, iso(next_boundary))
                        frontier = expected_ts
                        found = True
                        break
                    if await sleep_or_stop(stop, args.burst_interval):
                        break

                if stop.is_set():
                    break

                # A boundary occasionally lists more than one window, and a missed
                # window needs a resync — either way, sweep forward to be safe.
                if found:
                    frontier = await sweep_forward(client, frontier, args)
                else:
                    log.warning("expected %s did not list by %s - re-scanning frontier",
                                slug_for(expected_ts), iso(deadline))
                    frontier = await sweep_forward(client, frontier, args)
            except Exception as e:
                log.warning("poll cycle error: %s", e)
                if await sleep_or_stop(stop, 5):
                    break

    log.info("stopped.")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Track newly-listed 24h-ahead Polymarket BTC 5m windows.")
    p.add_argument("--burst-lead", type=float, default=DEFAULT_BURST_LEAD,
                   help="start burst-polling this many seconds before the boundary (default %(default)s)")
    p.add_argument("--burst-interval", type=float, default=DEFAULT_BURST_INTERVAL,
                   help="seconds between burst probes of the expected slug (default %(default)s)")
    p.add_argument("--burst-max-wait", type=float, default=DEFAULT_BURST_MAX_WAIT,
                   help="seconds after the boundary to keep bursting before re-scanning (default %(default)s)")
    p.add_argument("--miss-tolerance", type=int, default=DEFAULT_MISS_TOLERANCE,
                   help="consecutive 404s that mark the listing edge (default %(default)s)")
    p.add_argument("--max-scan-ahead-h", type=float, default=DEFAULT_MAX_SCAN_AHEAD_H,
                   help="safety cap on forward probing in hours (default %(default)s)")
    p.add_argument("--log-dir", default=DEFAULT_LOG_DIR,
                   help="output directory for logs (default %(default)s)")
    return p.parse_args()


if __name__ == "__main__":
    try:
        asyncio.run(run(parse_args()))
    except KeyboardInterrupt:
        pass
