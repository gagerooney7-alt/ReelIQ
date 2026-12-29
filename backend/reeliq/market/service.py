"""Turn stored market data into the two numbers shown on screen."""
from __future__ import annotations

import re
import zlib
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone

import numpy as np
import psycopg

from .pricing import PriceEstimate, Sale, estimate_price
from .guide import refresh_graded
from .reference import refresh
from .sellthrough import FittedModel, Observations, Prediction

TRAINING_WINDOW = timedelta(days=120)
MAX_REFERENCE_AGE = timedelta(days=30)  # older published prices are not shown as current


@dataclass(frozen=True)
class Quote:
    card_id: int
    price: PriceEstimate
    sell_through: Prediction
    grade: str = ""


def _published(conn: psycopg.Connection, card_id: int, grade: str, now: datetime) -> tuple[float, str] | None:
    """A published price for exactly this grade. A graded card never gets an ungraded price, or the reverse."""
    options = [grade]
    number = re.fullmatch(r"[A-Z]+ (\d(?:\.5)?)", grade)
    if number:  # below 10, price guides publish one figure for all services: 9.5, 9, "8 or 8.5", "7 or 7.5"
        options.append(number[1] if number[1] == "9.5" else number[1][0])
    for g in options:
        row = conn.execute(
            """SELECT market FROM reference_prices WHERE card_id=%s AND grade=%s AND currency='USD' AND market > 0
                 AND as_of > %s ORDER BY (variant = 'normal') DESC, market ASC LIMIT 1""",
            (card_id, g, now - MAX_REFERENCE_AGE)).fetchone()
        if row:
            return float(row[0]), g
    return None


def price_card(conn: psycopg.Connection, card_id: int, now: datetime, grade: str = "") -> PriceEstimate:
    sales = [Sale(float(p), t) for p, t in conn.execute(
        """SELECT price, ended_at FROM listings
           WHERE card_id=%s AND grade=%s AND outcome='sold' AND ended_at > %s AND currency='USD'""",
        (card_id, grade, now - timedelta(days=90)))]
    ref = _published(conn, card_id, grade, now)
    estimate = estimate_price(sales, now, ref[0] if ref else None)
    if estimate.basis == "market_reference" and ref[1] != grade:
        return replace(estimate, basis="any_service_reference")
    return estimate


def group_id(card_id: int, grade: str) -> int:
    """The same number on every load, because validation compares two snapshots of the data."""
    return card_id << 20 | (zlib.crc32(grade.encode()) & 0xFFFFF if grade else 0)


def load_observations(
    conn: psycopg.Connection, as_of: datetime, card_id: int | None = None, grade: str = ""
) -> tuple[Observations, np.ndarray]:
    """Listings as they were known at `as_of`; later sales count as still active.

    With `card_id`, only that card in that grade. A card's grades sell at very
    different speeds, so each card and grade pair is its own group in the model.

    Returns the observations and each listing's start time (unix seconds).
    """
    rows = conn.execute(
        """WITH l AS (
             SELECT * FROM listings
             WHERE first_seen_at < %(t)s AND listed_at > %(start)s AND currency='USD' AND price > 0
               AND (%(card)s::bigint IS NULL OR (card_id = %(card)s AND grade = %(grade)s)))
           SELECT l.card_id, l.price, l.listed_at, l.first_seen_at,
                  LEAST(COALESCE(l.ended_at, l.last_seen_at), %(t)s),
                  l.outcome = 'sold' AND l.ended_at <= %(t)s,
                  (SELECT count(*) FROM listings o WHERE o.card_id = l.card_id AND o.grade = l.grade
                     AND o.listed_at <= l.listed_at AND o.listing_id <> l.listing_id
                     AND COALESCE(o.ended_at, o.last_seen_at) > l.listed_at),
                  l.grade
           FROM l""",
        {"t": as_of, "start": as_of - TRAINING_WINDOW, "card": card_id, "grade": grade}).fetchall()
    groups = sorted({(r[0], r[7]) for r in rows})
    reference = {g: price_card(conn, g[0], as_of, g[1]).value for g in groups}
    rows = [r for r in rows if reference[r[0], r[7]]]
    day = lambda a, b: max((b - a).total_seconds() / 86400, 0.0)  # noqa: E731
    obs = Observations(
        card=np.array([group_id(r[0], r[7]) for r in rows], dtype=np.int64),
        price=np.array([float(r[1]) for r in rows]),
        reference=np.array([reference[r[0], r[7]] for r in rows], dtype=float),
        supply=np.array([r[6] for r in rows], dtype=float),
        entry=np.array([day(r[2], r[3]) for r in rows]),
        exit=np.array([day(r[2], r[4]) for r in rows]),
        sold=np.array([bool(r[5]) for r in rows], dtype=bool),
    )
    return obs, np.array([r[2].timestamp() for r in rows])


def latest_model(conn: psycopg.Connection) -> FittedModel | None:
    row = conn.execute(
        "SELECT params FROM model_fits WHERE accepted ORDER BY fitted_at DESC LIMIT 1").fetchone()
    return FittedModel.from_dict(row[0]) if row else None


def quote(conn: psycopg.Connection, card_id: int, now: datetime | None = None, grade: str = "",
          ask: float | None = None) -> Quote:
    """The market for a card in one grade ('' is ungraded). With `ask`, predicts a sale at that asking price."""
    now = now or datetime.now(timezone.utc)
    if grade:
        refresh_graded(conn, card_id)
    else:
        refresh(conn, card_id)
    price = price_card(conn, card_id, now, grade)
    if price.value is None:
        return Quote(card_id, price, Prediction(None, reason="no_price"), grade)
    model = latest_model(conn)
    if model is None:
        return Quote(card_id, price, Prediction(None, reason="no_validated_model"), grade)
    history, _ = load_observations(conn, now, card_id, grade)
    supply = conn.execute("SELECT count(*) FROM listings WHERE card_id=%s AND grade=%s AND outcome='active'",
                          (card_id, grade)).fetchone()[0]
    return Quote(card_id, price, model.predict(history, ask or price.value, price.value, supply), grade)
