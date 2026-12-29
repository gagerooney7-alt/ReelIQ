"""Import card catalogs:  python -m reeliq.ingest [provider ...]"""
import asyncio
import sys

import httpx
import psycopg

from .catalog.registry import PROVIDERS
from .config import settings
from .db import migrate, upsert_cards

BATCH = 1000


async def ingest(keys: list[str]) -> None:
    with psycopg.connect(settings.database_url) as conn:
        migrate(conn)
        async with httpx.AsyncClient(headers={"User-Agent": "card-catalog-importer/1.0", "Accept": "application/json"}) as client:
            for key in keys:
                batch, total = [], 0
                async for card in PROVIDERS[key].cards(client):
                    batch.append(card)
                    if len(batch) == BATCH:
                        upsert_cards(conn, key, batch)
                        total, batch = total + len(batch), []
                upsert_cards(conn, key, batch)
                print(f"{key}: {total + len(batch)} cards")


if __name__ == "__main__":
    asyncio.run(ingest(sys.argv[1:] or list(PROVIDERS)))
