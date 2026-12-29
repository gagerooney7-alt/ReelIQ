"""Published prices by grade from the PriceCharting and SportsCardsPro API (paid token needed).

The guide also covers sports cards, which have no open catalog. A graded sports
card prints its year, set, player and number on the label, which is enough to
look it up. Both kinds of match must agree on name and number, or nothing is shown.
"""
from __future__ import annotations

import re
import threading
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import httpx
import psycopg

from ..config import settings

RECHECK = timedelta(hours=24)
CARDS, SPORTS = "https://www.pricecharting.com", "https://www.sportscardspro.com"
# The guide's field names come from its video game listings; for cards they mean these grades.
FIELDS = {
    "manual-only-price": "PSA 10", "bgs-10-price": "BGS 10", "condition-17-price": "CGC 10",
    "condition-18-price": "SGC 10", "condition-19-price": "CGC 10 Pristine", "condition-20-price": "BGS 10 Black Label",
    "condition-21-price": "TAG 10", "condition-22-price": "ACE 10",
    "box-only-price": "9.5", "graded-price": "9", "new-price": "8", "cib-price": "7",  # any grading service
}
_IGNORE = {"holo", "the", "of", "game", "cards", "card", "pokemon", "baseball", "basketball", "football", "hockey", "soccer"}

_client = httpx.Client(headers={"User-Agent": "card-price-client/1.0"}, timeout=6.0)
_busy = threading.Lock()


def _get(site: str, path: str, **params) -> dict:
    r = _client.get(f"{site}/api/{path}", params={"t": settings.pricecharting_token, **params})
    r.raise_for_status()
    data = r.json()
    if data.get("status") != "success":
        raise ValueError(data.get("error-message", "price guide error"))
    return data


def _words(s: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", s.lower().replace("&", "and").replace("'", "")))


def _split(product: str) -> tuple[str, str | None, set[str]]:
    """"Charizard [1st Edition] #4" -> name, number, variant words."""
    number = re.search(r"#\s*([A-Za-z0-9\-]+)", product)
    variant = _words(" ".join(re.findall(r"\[([^\]]*)\]", product)))
    return re.sub(r"\[[^\]]*\]|#\s*\S+", " ", product), number[1].lstrip("0").upper() if number else None, variant


def choose(products: list[dict], name: str, number: str | None, group: str, label: str = "") -> str | None:
    """The one product that is certainly this card. `group` is its set; `label` is any printed description."""
    known = _words(f"{name} {group} {label}")
    scored = []
    for p in products:
        title, n, variant = _split(p.get("product-name", ""))
        if not number or n != number.lstrip("0").upper() or not (_words(title) - _IGNORE) <= known:
            continue
        console = _words(p.get("console-name", "")) - _IGNORE
        if any(w.isdigit() and len(w) == 4 and label and w not in known for w in console):
            continue  # a different year
        shared = len(console & known) / max(len(console), 1)
        if shared < 0.5 or not variant <= known:
            continue  # another set, or a special version the card is not known to be
        scored.append((shared + 0.1 * len(variant), str(p["id"])))
    scored.sort(reverse=True)
    if not scored or (len(scored) > 1 and scored[0][0] == scored[1][0]):
        return None
    return scored[0][1]


def _store(conn: psycopg.Connection, card_id: int, product: dict, now: datetime) -> None:
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT INTO reference_prices (card_id, source, variant, grade, market, as_of)
               VALUES (%s, 'pricecharting', %s, %s, %s, %s) ON CONFLICT (card_id, source, variant) DO UPDATE SET
                 market=EXCLUDED.market, as_of=EXCLUDED.as_of""",
            [(card_id, g, g, product[f] / 100, now) for f, g in FIELDS.items() if product.get(f)])
        cur.execute(
            """INSERT INTO guide_products VALUES (%s, %s, %s)
               ON CONFLICT (card_id) DO UPDATE SET product_id=EXCLUDED.product_id, checked_at=EXCLUDED.checked_at""",
            (card_id, str(product["id"]) if product.get("id") else None, now))
    conn.commit()


def refresh_graded(conn: psycopg.Connection, card_id: int) -> None:
    """Fetch prices for every grade at most once a day per card. Failures leave old data alone."""
    if not settings.pricecharting_token:
        return
    now = datetime.now(timezone.utc)
    row = conn.execute(
        """SELECT c.name, c.number, c.set_name, c.game, g.product_id, g.checked_at
           FROM cards c LEFT JOIN guide_products g ON g.card_id = c.id WHERE c.id=%s""", (card_id,)).fetchone()
    if not row or (row[5] and now - row[5] < RECHECK):
        return
    name, number, group, game, product_id, _ = row
    site = SPORTS if game == "sports" else CARDS
    try:
        with _busy:
            if not product_id:
                found = _get(site, "products", q=f"{name} {number or ''} {group or ''}".strip())["products"]
                product_id = choose(found, name, number, group or "")
            product = _get(site, "product", id=product_id) if product_id else {}
    except (httpx.HTTPError, ValueError, KeyError):
        return
    _store(conn, card_id, product, now)


@lru_cache(maxsize=500)
def _search_label(description: tuple[str, ...]) -> tuple[str, dict] | None:
    text = " ".join(description)
    number = re.search(r"#\s*([A-Za-z0-9\-]+)", text)
    if not number:
        return None
    for site in (SPORTS, CARDS):
        with _busy:
            found = _get(site, "products", q=text.replace("#", ""))["products"]
        product_id = choose(found, "", number[1], "", text)
        if product_id:
            return site, _get(site, "product", id=product_id)
    return None


def from_label(conn: psycopg.Connection, description: tuple[str, ...]) -> tuple[int, str] | None:
    """Identify a card that is in no open catalog from its grading label. Returns its card id and name."""
    if not settings.pricecharting_token or not description:
        return None
    try:
        found = _search_label(description)
    except (httpx.HTTPError, ValueError, KeyError):
        return None
    if not found:
        return None
    site, product = found
    name, number, _ = _split(product["product-name"])
    name = " ".join(name.split())
    card_id = conn.execute(
        """INSERT INTO cards (source, source_id, game, name, set_name, number) VALUES ('pricecharting', %s, %s, %s, %s, %s)
           ON CONFLICT (source, source_id) DO UPDATE SET name=EXCLUDED.name RETURNING id""",
        (str(product["id"]), "sports" if site == SPORTS else "other", name, product.get("console-name"), number)).fetchone()[0]
    _store(conn, card_id, product, datetime.now(timezone.utc))
    return card_id, name
