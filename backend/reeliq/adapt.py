"""Teach the image matcher to ignore camera effects:  python -m reeliq.adapt

The stock embedding changes a lot with blur, glare and tilt. This measures those
changes on a sample of cards, suppresses the directions they move in (within-class
whitening), keeps the 512 most informative directions, and re-projects the index.
Cards reserved for `reeliq.evaluate` are never sampled.
"""
from __future__ import annotations

import argparse
import asyncio

import cv2
import httpx
import numpy as np
import psycopg

from .config import settings
from .embed import DIMS, MODEL, PROJECTION, embed_raw, load_projection, project, to_sql
from .evaluate import degrade

RIDGE = 0.3  # relative to the mean within-card variance


async def _download(rows: list[tuple[int, str]]) -> dict[int, bytes]:
    gate, out = asyncio.Semaphore(8), {}
    async with httpx.AsyncClient(timeout=30, headers={"User-Agent": "card-catalog-importer/1.0"}) as client:
        async def one(cid, url):
            async with gate:
                try:
                    r = await client.get(url)
                except httpx.HTTPError:
                    return
                if r.status_code == 200:
                    out[cid] = r.content
        await asyncio.gather(*(one(*r) for r in rows))
    return out


def learn(conn: psycopg.Connection, sample: int) -> None:
    from concurrent.futures import ThreadPoolExecutor

    rows = conn.execute(
        """SELECT c.id, c.image_url, e.raw::text FROM cards c JOIN card_embeddings e ON e.card_id = c.id
           WHERE e.model = %s ORDER BY c.id""", (MODEL,)).fetchall()
    conn.commit()
    raw = np.array([np.fromstring(r[2][1:-1], sep=",", dtype=np.float32) for r in rows])
    reserved = {r[0] for r in conn.execute("SELECT id FROM cards WHERE md5(id::text || 'eval') < '10'")}
    conn.commit()
    rng = np.random.default_rng(0)
    chosen = [i for i in rng.permutation(len(rows)) if rows[i][0] not in reserved][:sample]
    images = asyncio.run(_download([(rows[i][0], rows[i][1]) for i in chosen]))

    def shifts(i):
        data = images.get(rows[i][0])
        img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR) if data else None
        if img is None:
            return []
        r = np.random.default_rng(int(rows[i][0]))
        return [embed_raw(degrade(img, int(r.uniform(260, 560)), r, flip=False)) - raw[i] for _ in range(2)]

    with ThreadPoolExecutor(4) as pool:
        d = np.array([s for group in pool.map(shifts, chosen) for s in group])
    values, vectors = np.linalg.eigh(d.T @ d / len(d))
    whiten = (vectors / np.sqrt(values + RIDGE * values.mean())) @ vectors.T
    mean = raw.mean(axis=0)
    _, _, axes = np.linalg.svd((raw - mean) @ whiten, full_matrices=False)
    np.savez_compressed(PROJECTION, mean=mean.astype(np.float32), matrix=(whiten @ axes[:DIMS].T).astype(np.float16))
    print(f"learned from {len(d)} views of {len(images)} cards")


def reproject(conn: psycopg.Connection) -> None:
    load_projection.cache_clear()
    rows = conn.execute("SELECT id, raw::text FROM card_embeddings WHERE model=%s", (MODEL,)).fetchall()
    vectors = project(np.array([np.fromstring(r[1][1:-1], sep=",", dtype=np.float32) for r in rows]))
    conn.execute("DROP INDEX IF EXISTS card_embeddings_hnsw")
    conn.execute("CREATE TEMP TABLE fresh (id BIGINT, embedding VECTOR(512)) ON COMMIT DROP")
    with conn.cursor().copy("COPY fresh FROM STDIN") as copy:
        for (rid, _), v in zip(rows, vectors):
            copy.write_row((rid, to_sql(v)))
    conn.execute("UPDATE card_embeddings e SET embedding = f.embedding FROM fresh f WHERE f.id = e.id")
    conn.execute("CREATE INDEX card_embeddings_hnsw ON card_embeddings USING hnsw (embedding vector_cosine_ops)")
    conn.commit()
    print(f"re-projected {len(rows)} cards")


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--sample", type=int, default=1500)
    a.add_argument("--reproject-only", action="store_true")
    args = a.parse_args()
    with psycopg.connect(settings.database_url) as connection:
        if not args.reproject_only:
            learn(connection, args.sample)
        reproject(connection)
