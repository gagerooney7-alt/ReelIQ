"""Magic: The Gathering catalog and daily USD prices from Scryfall."""
from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from datetime import datetime, timezone

import httpx

from .base import CatalogCard, ReferencePrice

SEARCH = "https://api.scryfall.com/cards/search"
DELAY = 0.5  # stay well inside Scryfall's request limits


class ScryfallProvider:
    key = "scryfall"

    def __init__(self, query: str = "game:paper lang:en"):
        self.query = query

    async def cards(self, client: httpx.AsyncClient) -> AsyncIterator[CatalogCard]:
        url, params = SEARCH, {"q": self.query, "unique": "prints", "order": "released"}
        now = datetime.now(timezone.utc)
        while url:
            for attempt in range(4):
                r = await client.get(url, params=params, timeout=60)
                if r.status_code != 429 and r.status_code < 500:
                    break
                await asyncio.sleep(5 * 2**attempt)
            r.raise_for_status()
            page = r.json()
            for c in page["data"]:
                yield parse(c, now)
            url, params = page.get("next_page"), None
            await asyncio.sleep(DELAY)


def parse(c: dict, now: datetime) -> CatalogCard:
    face = c if "image_uris" in c else (c.get("card_faces") or [{}])[0]
    prices = [
        ReferencePrice("scryfall", variant, float(c["prices"][key]), None, now)
        for variant, key in (("normal", "usd"), ("foil", "usd_foil"), ("etched", "usd_etched"))
        if c.get("prices", {}).get(key)
    ]
    return CatalogCard(
        source_id=c["id"], game="mtg", name=c["name"].split(" // ")[0], set_name=c["set_name"],
        set_code=c["set"].upper(), number=c["collector_number"], year=int(c["released_at"][:4]),
        rarity=c.get("rarity"), image_url=(face.get("image_uris") or {}).get("small"),
        extra={"full_name": c["name"]}, prices=prices,
    )
