"""Watch fixed-price listings through eBay's official Browse API:  python -m reeliq.market.ebay

eBay's completed-sales API (Marketplace Insights) is only open to approved
partners, so time-to-sale is measured directly: record listings for the cards
people scan, look again on every run, and note which sold and which just ended.
Needs REELIQ_EBAY_CLIENT_ID and REELIQ_EBAY_CLIENT_SECRET. Run it every few hours.

Known limits: a sale is dated to the midpoint between two checks, and an accepted
Best Offer is recorded at the asking price because eBay does not publish it.
"""
from __future__ import annotations

import re
import time
from datetime import datetime, timedelta, timezone

import httpx
import psycopg

from ..config import settings
from ..labels import from_title

API = "https://api.ebay.com"
SINGLES = {"sports": "261328"}
CCG_SINGLES = "183454"
WATCH_FOR = timedelta(days=45)
MAX_CARDS = 1500  # two calls or so per card keeps a run inside the default daily quota

GRADED = "2750"  # eBay's condition id for professionally graded cards

_GRADING = re.compile(r"\b(psa|bgs|bvg|beckett|cgc|csg|sgc|tag|ace|hga|gma|graded|slab(?:bed)?)\b", re.I)
_REJECT = re.compile(
    r"\b(lots?|bundle|playset|x\s?[2-9]|[2-9]\s?x|proxy|custom|replica|"
    r"digital|online code|code card|sealed|booster|pack|box|japanese|korean|chinese|german|french|italian|spanish)\b",
    re.I)


def _words(s: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", s.lower()))


def title_matches(title: str, name: str, number: str | None, total: str | None,
                  grade: str = "", condition_id: str | None = None) -> bool:
    """Keep only single copies of exactly this printing, in exactly this grade ('' is ungraded)."""
    rest = re.sub(re.escape(name), " ", title, flags=re.I)  # "Tag Team" and "Ace" can be part of a card's name
    if _REJECT.search(rest):
        return False
    if grade:
        if condition_id != GRADED or from_title(rest) != grade:
            return False
    elif condition_id == GRADED or _GRADING.search(rest):
        return False
    if not _words(name) <= _words(title):
        return False
    if not number:
        return False
    if total:
        return re.search(rf"(?<!\d)0*{re.escape(number)}\s*/\s*0*{re.escape(total)}(?!\d)", title, re.I) is not None
    return number.lower() in title.lower() if "-" in number else number.lower() in _words(title)


def total_price(item: dict) -> float | None:
    price = item.get("price") or {}
    if price.get("currency") != "USD":
        return None
    shipping = ((item.get("shippingOptions") or [{}])[0].get("shippingCost") or {}).get("value", 0)
    return round(float(price["value"]) + float(shipping), 2)


def outcome(item: dict | None, now: datetime) -> str:
    """What happened to a listing: active, sold, unsold, or unknown if eBay no longer returns it."""
    if item is None:
        return "unknown"
    stock = (item.get("estimatedAvailabilities") or [{}])[0]
    if stock.get("estimatedAvailabilityStatus") == "OUT_OF_STOCK":
        return "sold" if stock.get("estimatedSoldQuantity", 0) > 0 else "unsold"
    end = item.get("itemEndDate")
    if end and datetime.fromisoformat(end.replace("Z", "+00:00")) <= now:
        return "sold" if stock.get("estimatedSoldQuantity", 0) > 0 else "unsold"
    return "active"


class Ebay:
    def __init__(self, client_id: str, secret: str):
        self.http = httpx.Client(base_url=API, timeout=20)
        self.auth = (client_id, secret)
        self.token, self.expires = "", 0.0

    def _get(self, path: str, params: dict | None = None) -> dict | None:
        if time.time() > self.expires - 60:
            r = self.http.post("/identity/v1/oauth2/token", auth=self.auth, data={
                "grant_type": "client_credentials", "scope": "https://api.ebay.com/oauth/api_scope"})
            r.raise_for_status()
            self.token, self.expires = r.json()["access_token"], time.time() + r.json()["expires_in"]
        r = self.http.get(path, params=params, headers={
            "Authorization": f"Bearer {self.token}", "X-EBAY-C-MARKETPLACE-ID": "EBAY_US"})
        if r.status_code == 404:
            return None
        r.raise_for_status()
        return r.json()

    def search(self, query: str, category: str) -> list[dict]:
        page = self._get("/buy/browse/v1/item_summary/search", {
            "q": query, "category_ids": category, "limit": 200, "filter": "buyingOptions:{FIXED_PRICE},itemLocationCountry:US"})
        return (page or {}).get("itemSummaries", [])

    def item(self, item_id: str) -> dict | None:
        return self._get(f"/buy/browse/v1/item/{item_id}")


def track(conn: psycopg.Connection, ebay, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    cards = conn.execute(
        """SELECT c.id, c.game, c.name, c.number, c.printed_total, c.set_name, w.grade FROM cards c
           JOIN watched_cards w ON w.card_id = c.id WHERE w.last_scanned > %s
           ORDER BY w.last_scanned DESC LIMIT %s""", (now - WATCH_FOR, MAX_CARDS)).fetchall()
    counts = {"cards": len(cards), "active": 0, "sold": 0, "unsold": 0, "unknown": 0}
    for cid, game, name, number, total, set_name, grade in cards:
        printed = f"{number}/{total}" if total else number or ""
        query = f"{name} {printed}" if total or "-" in printed else f"{name} {printed} {set_name or ''}"
        seen = set()
        for item in ebay.search(f"{query.strip()} {grade}".strip(), SINGLES.get(game, CCG_SINGLES)):
            price = total_price(item)
            if price is None or not item.get("itemCreationDate") or not title_matches(
                    item["title"], name, number, total, grade, item.get("conditionId")):
                continue
            seen.add(item["itemId"])
            conn.execute(
                """INSERT INTO listings (source, listing_id, card_id, grade, price, condition, listed_at, first_seen_at, last_seen_at)
                   VALUES ('ebay', %s, %s, %s, %s, %s, %s, %s, %s)
                   ON CONFLICT (source, listing_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at, price = EXCLUDED.price
                   WHERE listings.outcome = 'active'""",
                (item["itemId"], cid, grade, price, item.get("condition"), item["itemCreationDate"], now, now))
        counts["active"] += len(seen)
        gone = conn.execute(
            """SELECT listing_id, last_seen_at FROM listings
               WHERE card_id=%s AND grade=%s AND source='ebay' AND outcome='active' AND NOT listing_id = ANY(%s)""",
            (cid, grade, list(seen))).fetchall()
        for listing_id, last_seen in gone:
            result = outcome(ebay.item(listing_id), now)
            if result == "active":
                conn.execute("UPDATE listings SET last_seen_at=%s WHERE source='ebay' AND listing_id=%s", (now, listing_id))
                continue
            counts[result] += 1
            ended = last_seen + (now - last_seen) / 2 if result != "unknown" else last_seen
            conn.execute("UPDATE listings SET outcome=%s, ended_at=%s WHERE source='ebay' AND listing_id=%s",
                         (result, ended, listing_id))
        conn.commit()
    return counts


if __name__ == "__main__":
    if not (settings.ebay_client_id and settings.ebay_client_secret):
        raise SystemExit("Set REELIQ_EBAY_CLIENT_ID and REELIQ_EBAY_CLIENT_SECRET first (developer.ebay.com).")
    with psycopg.connect(settings.database_url) as connection:
        print(track(connection, Ebay(settings.ebay_client_id, settings.ebay_client_secret)))
