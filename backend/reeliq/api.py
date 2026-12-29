from __future__ import annotations

import asyncio
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, Form, HTTPException, UploadFile
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import GZipMiddleware
from psycopg_pool import ConnectionPool

from .config import settings
from .db import migrate
from .market.guide import from_label
from .market.pricing import PriceEstimate
from .market.sellthrough import Prediction
from .market.service import Quote, quote
from .embed import embed
from .graded import KINDS, read_label, see
from .labels import Label
from .recognize import Match, read_text
from .selling.routes import router as selling

MAX_CROPS = 12
MAX_CROP_BYTES = 400_000
WORKERS = max(2, os.cpu_count() or 2)


def _warm_up(everyone: threading.Barrier) -> None:
    blank = np.full((670, 480, 3), 255, np.uint8)
    cv2.putText(blank, "WARM UP", (60, 120), cv2.FONT_HERSHEY_SIMPLEX, 2, (0, 0, 0), 4)
    embed(blank)
    read_text(blank)
    read_label(blank)
    everyone.wait(timeout=60)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.pool = ConnectionPool(settings.database_url, min_size=1, max_size=WORKERS + 2, open=True)
    app.state.workers = ThreadPoolExecutor(WORKERS)
    # Load the models in every worker now, so the first scan is not the slow one.
    everyone = threading.Barrier(WORKERS)
    list(app.state.workers.map(_warm_up, [everyone] * WORKERS))
    with app.state.pool.connection() as conn:
        migrate(conn)
    yield
    app.state.workers.shutdown(cancel_futures=True)
    app.state.pool.close()


app = FastAPI(title="CompHound", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=2000)
app.include_router(selling)


def market_json(q: Quote) -> dict:
    p, s = q.price, q.sell_through
    return {
        "price": {"value": p.value, "basis": p.basis, "comps": p.comps, "low": p.low, "high": p.high},
        # Always a model prediction, never a marketplace statistic.
        "sell_7d": {"probability": s.probability, "low": s.low, "high": s.high, "kind": "model_prediction",
                    "listings": s.listings, "sales": s.sales, "reason": s.reason},
    }


def _graded_json(label: Label | None) -> dict:
    """`grade` is null while the case is recognised as graded but its label has not been read."""
    if label is None or label.key is None:
        return {"grade": None, "company": label.company or None if label else None, "sure": False, "cert": None}
    return {"grade": label.key, "company": label.company, "sure": label.sure, "cert": label.cert}


def _identify(data: bytes, kind: str) -> dict | None:
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if image is None or min(image.shape[:2]) < 100 or max(image.shape[:2]) > 2000:
        return None
    with app.state.pool.connection() as conn:
        seen = see(conn, image, kind)
        match, grade = seen.match, seen.label.key if seen.label else None
        if match is None and grade:
            found = from_label(conn, seen.label.description)
            match = Match(*found, 1.0) if found else None
        if match is None and not seen.cased:
            return None
        graded = _graded_json(seen.label) if seen.cased else None
        if match is None or (seen.cased and grade is None):
            # Never price a graded card without its grade: the ungraded price could be far off.
            market = market_json(Quote(0, PriceEstimate(None, "none"), Prediction(None, reason="grade_unread")))
        else:
            conn.execute("INSERT INTO watched_cards (card_id, grade, last_scanned) VALUES (%s, %s, now())"
                         " ON CONFLICT (card_id, grade) DO UPDATE SET last_scanned = now()", (match.card_id, grade or ""))
            market = market_json(quote(conn, match.card_id, grade=grade or ""))
        card = None
        if match:
            row = conn.execute("SELECT game, set_name, number, image_url FROM cards WHERE id=%s",
                               (match.card_id,)).fetchone()
            card = {"id": match.card_id, "name": match.name, "game": row[0], "set": row[1],
                    "number": row[2], "image": row[3]}
        return {"card": card, "graded": graded, "turned": seen.turned, "confidence": match.probability if match else 0.0, **market}


@app.post("/v1/recognize")
async def recognize_crops(crops: list[UploadFile], kinds: list[str] = Form([])) -> dict:
    """Identify several crops at once. Results line up with the crops; null means not sure yet.

    `kinds` says what the scanner saw: "card", "cased" (a card inside a grading case)
    or "case" (only the outline of a case).
    """
    if len(crops) > MAX_CROPS:
        raise HTTPException(413, f"at most {MAX_CROPS} crops")
    kinds = kinds or ["card"] * len(crops)
    if len(kinds) != len(crops) or not set(kinds) <= set(KINDS):
        raise HTTPException(422, "kinds must line up with crops")
    blobs = [await c.read(MAX_CROP_BYTES + 1) for c in crops]
    if any(len(b) > MAX_CROP_BYTES for b in blobs):
        raise HTTPException(413, "crop too large")
    loop = asyncio.get_running_loop()
    results = await asyncio.gather(
        *(loop.run_in_executor(app.state.workers, _identify, b, k) for b, k in zip(blobs, kinds)))
    return {"results": results}


@app.get("/v1/cards/{card_id}/market")
def card_market(card_id: int, grade: str = "", ask: float | None = None) -> dict:
    with app.state.pool.connection() as conn:
        if not conn.execute("SELECT 1 FROM cards WHERE id=%s", (card_id,)).fetchone():
            raise HTTPException(404)
        return market_json(quote(conn, card_id, grade=grade, ask=ask if ask and ask > 0 else None))


@app.get("/v1/health")
def health() -> dict:
    with app.state.pool.connection() as conn:
        cards, embedded, listings = conn.execute(
            "SELECT (SELECT count(*) FROM cards), (SELECT count(*) FROM card_embeddings),"
            " (SELECT count(*) FROM listings)").fetchone()
        model = conn.execute("SELECT metrics FROM model_fits WHERE accepted ORDER BY fitted_at DESC LIMIT 1").fetchone()
    return {"cards": cards, "embedded": embedded, "listings": listings,
            "sell_through_model": model[0] if model else None}


class WebApp(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        # Built assets have content hashes in their names, so they never change.
        response.headers["Cache-Control"] = (
            "public, max-age=31536000, immutable" if path.startswith("assets") else "no-cache")
        return response


WEB = Path(__file__).resolve().parents[2] / "web" / "dist"
if WEB.is_dir():
    app.mount("/", WebApp(directory=WEB, html=True), name="web")
