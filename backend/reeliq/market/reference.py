"""On-demand published prices for catalogs that do not ship prices with the import."""
from __future__ import annotations

import re
import threading
from datetime import datetime, timedelta, timezone

import httpx
import psycopg

RECHECK = timedelta(hours=24)
TCGDEX = "https://api.tcgdex.net/v2/en"

_client = httpx.Client(headers={"User-Agent": "card-price-client/1.0"}, timeout=3.0)
_sets: dict[str, str] | None = None
_lock = threading.Lock()


def _plain(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower().replace("&", "and"))


def _tcgdex_set(set_id: str, set_name: str) -> str | None:
    """Both catalogs agree on most set ids; newer sets differ and are joined by name."""
    global _sets
    with _lock:
        if _sets is None:
            r = _client.get(f"{TCGDEX}/sets", timeout=10)
            r.raise_for_status()
            _sets = {s["id"]: s["id"] for s in r.json()} | {_plain(s["name"]): s["id"] for s in r.json()}
    return _sets.get(set_id) or _sets.get(_plain(set_name or ""))


def _tcgdex_prices(source_id: str, set_name: str, number: str) -> list[tuple]:
    set_id = _tcgdex_set(source_id.rsplit("-", 1)[0], set_name)
    if not set_id:
        return []
    for local in dict.fromkeys((number, number.zfill(3))):
        r = _client.get(f"{TCGDEX}/cards/{set_id}-{local}")
        if r.status_code == 200:
            break
        if r.status_code != 404:
            r.raise_for_status()
    else:
        return []
    data = (r.json().get("pricing") or {}).get("tcgplayer") or {}
    if data.get("unit") != "USD" or not data.get("updated"):
        return []
    as_of = datetime.fromisoformat(data["updated"].replace("Z", "+00:00"))
    return [("tcgplayer", variant, v.get("marketPrice"), v.get("lowPrice"), as_of)
            for variant, v in data.items() if isinstance(v, dict) and v.get("marketPrice")]


SOURCES = {"pokemontcg": _tcgdex_prices}


def refresh(conn: psycopg.Connection, card_id: int) -> None:
    """Fetch current published prices at most once a day per card. Failures leave old data alone."""
    row = conn.execute(
        "SELECT source, source_id, set_name, number, price_checked_at FROM cards WHERE id=%s",
        (card_id,)).fetchone()
    now = datetime.now(timezone.utc)
    if not row or row[0] not in SOURCES or (row[4] and now - row[4] < RECHECK):
        return
    try:
        prices = SOURCES[row[0]](row[1], row[2], row[3])
    except (httpx.HTTPError, ValueError, KeyError):
        return
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT INTO reference_prices (card_id, source, variant, market, low, as_of)
               VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (card_id, source, variant) DO UPDATE SET
                 market=EXCLUDED.market, low=EXCLUDED.low, as_of=EXCLUDED.as_of""",
            [(card_id, *p) for p in prices])
        cur.execute("UPDATE cards SET price_checked_at=%s WHERE id=%s", (now, card_id))
    conn.commit()
