"""Yu-Gi-Oh! catalog from YGOPRODeck. One row per printed set code (e.g. CT13-EN003)."""
from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import datetime, timezone

import httpx

from .base import CatalogCard, ReferencePrice

URL = "https://db.ygoprodeck.com/api/v7/cardinfo.php"


class YugiohProvider:
    key = "ygoprodeck"

    async def cards(self, client: httpx.AsyncClient) -> AsyncIterator[CatalogCard]:
        r = await client.get(URL, timeout=120)
        r.raise_for_status()
        now = datetime.now(timezone.utc)
        printings: dict[str, CatalogCard] = {}
        for c in r.json()["data"]:
            for s in c.get("card_sets") or []:
                code = s["set_code"]
                card = printings.get(code)
                if card is None:
                    card = printings[code] = CatalogCard(
                        source_id=code, game="yugioh", name=c["name"], set_name=s["set_name"],
                        set_code=code.split("-")[0], number=code, rarity=s.get("set_rarity"),
                        image_url=c["card_images"][0]["image_url_small"], extra={"passcode": c["id"]},
                    )
                # The same code can exist in several rarities, which look different but read the same.
                price = float(s.get("set_price") or 0)
                if price > 0 and card.name == c["name"]:
                    variant = s.get("set_rarity") or "normal"
                    if all(p.variant != variant for p in card.prices):
                        card.prices.append(ReferencePrice("ygoprodeck", variant, price, None, now))
        for card in printings.values():
            yield card
