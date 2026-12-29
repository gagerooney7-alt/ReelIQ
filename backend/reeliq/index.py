"""Build the visual index:  python -m reeliq.index [--source KEY] [--set NAME ...] [--limit N]

Resumable: only cards without an embedding are fetched. Images are embedded and discarded.
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor

from urllib.parse import urlsplit

import cv2
import httpx
import numpy as np
import psycopg

from .config import settings
from .embed import MODEL, embed_raw, project, to_sql

CONCURRENCY = 8
BATCH = 200


def _embed_bytes(data: bytes) -> tuple[str, str] | None:
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        return None
    raw = embed_raw(image)
    return to_sql(raw), to_sql(project(raw))


async def build(source: str | None, sets: list[str] | None, limit: int | None) -> None:
    pool = ThreadPoolExecutor(3)
    loop = asyncio.get_running_loop()
    with psycopg.connect(settings.database_url) as conn:
        rows = conn.execute(
            """SELECT c.id, c.image_url FROM cards c
               WHERE c.image_url IS NOT NULL AND (%(src)s::text IS NULL OR c.source = %(src)s)
                 AND (%(sets)s::text[] IS NULL OR c.set_name = ANY(%(sets)s))
                 AND NOT EXISTS (SELECT 1 FROM card_embeddings e WHERE e.card_id=c.id AND e.model=%(m)s)
               ORDER BY c.year DESC NULLS LAST, c.id LIMIT %(n)s""",
            {"src": source, "sets": sets, "m": MODEL, "n": limit}).fetchall()
        conn.commit()  # do not hold table locks while downloading
        done = failed = 0
        blocked: set[str] = set()  # hosts this network refuses; asking again will not help
        async with httpx.AsyncClient(headers={"User-Agent": "card-catalog-importer/1.0"}, timeout=30) as client:

            async def one(card_id: int, url: str):
                host = urlsplit(url).hostname
                for attempt in range(3):
                    if host in blocked:
                        break
                    try:
                        r = await client.get(url)
                        if r.status_code == 200:
                            return card_id, await loop.run_in_executor(pool, _embed_bytes, r.content)
                        if r.status_code == 404:
                            break
                    except httpx.ProxyError:
                        blocked.add(host)
                        break
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(2**attempt)
                return card_id, None

            for start in range(0, len(rows), BATCH):
                gate = asyncio.Semaphore(CONCURRENCY)

                async def limited(row):
                    async with gate:
                        return await one(*row)

                results = await asyncio.gather(*(limited(r) for r in rows[start:start + BATCH]))
                good = [(cid, MODEL, *v) for cid, v in results if v]
                failed += len(results) - len(good)
                done += len(good)
                with conn.cursor() as cur:
                    cur.executemany(
                        "INSERT INTO card_embeddings (card_id, model, raw, embedding) VALUES (%s,%s,%s::vector,%s::vector)"
                        " ON CONFLICT DO NOTHING", good)
                conn.commit()
                print(f"{done}/{len(rows)} indexed, {failed} failed", flush=True)
        if blocked:
            print("network refused:", ", ".join(sorted(blocked)))


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--source")
    a.add_argument("--set", nargs="*", dest="sets")
    a.add_argument("--limit", type=int)
    args = a.parse_args()
    asyncio.run(build(args.source, args.sets, args.limit))
