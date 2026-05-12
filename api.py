from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import List, Optional

import httpx

from config import GAMMA_HOST, DATA_HOST
from models import BtcMarket, Position


# ── Network helpers ───────────────────────────────────────────────────────────
# These two functions hit Polymarket's REST surfaces that have no Python SDK
# equivalent — slug→market lookup lives on the Gamma API, and per-user
# positions live on the Data API. The CLOB SDK only knows how to fetch
# markets by condition_id (`get_market`) and balances per token
# (`get_balance_allowance`), neither of which can satisfy these queries.
async def fetch_market(slug: str) -> Optional[BtcMarket]:
    try:
        async with httpx.AsyncClient(timeout=6) as c:
            r = await c.get(f"{GAMMA_HOST}/markets/slug/{slug}")
            if r.status_code != 200:
                return None
            m = r.json()
            # Gamma API returns these fields as JSON-encoded strings
            ids_raw    = m.get("clobTokenIds", "[]")
            prices_raw = m.get("outcomePrices", '["0.5","0.5"]')
            ids    = json.loads(ids_raw)    if isinstance(ids_raw,    str) else ids_raw
            prices = json.loads(prices_raw) if isinstance(prices_raw, str) else prices_raw
            if len(ids) < 2:
                return None
            end_ts = datetime.fromisoformat(
                m["endDate"].replace("Z", "+00:00")
            ).timestamp()
            return BtcMarket(
                slug         = slug,
                condition_id = m["conditionId"],
                up_token     = str(ids[0]),
                down_token   = str(ids[1]),
                end_ts       = end_ts,
                up_price     = float(prices[0]),
                down_price   = float(prices[1]),
            )
    except Exception:
        return None


async def fetch_positions(address: str) -> List[Position]:
    if not address:
        return []
    try:
        async with httpx.AsyncClient(timeout=6) as c:
            r = await c.get(f"{DATA_HOST}/positions", params={"user": address})
            if r.status_code != 200:
                return []
            positions: List[Position] = []
            for p in r.json():
                if "btc-updown-5m" not in p.get("slug", ""):
                    continue
                size = float(p.get("size", 0))
                if size <= 0:
                    continue
                avg = float(p.get("avgPrice", 0))
                cur_val = float(p.get("currentValue", 0))
                cur_price = cur_val / size if size else avg
                # Parse creation timestamp (ISO string or Unix ms)
                raw_ts = p.get("startDate") or p.get("createdAt") or p.get("startTime") or ""
                created_at = ""
                if raw_ts:
                    try:
                        dt = datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
                        created_at = dt.strftime("%m-%d %H:%M")
                    except Exception:
                        try:
                            created_at = datetime.fromtimestamp(
                                int(raw_ts) / 1000, tz=timezone.utc
                            ).strftime("%m-%d %H:%M")
                        except Exception:
                            created_at = str(raw_ts)[:16]
                positions.append(Position(
                    label      = p.get("outcome", "?"),
                    size       = size,
                    avg_price  = avg,
                    cur_price  = cur_price,
                    created_at = created_at,
                ))
            return positions
    except Exception:
        return []
