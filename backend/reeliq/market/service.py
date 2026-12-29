"""Turn stored market data into the two numbers shown on screen."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import numpy as np
import psycopg

from .pricing import PriceEstimate, Sale, estimate_price
from .reference import refresh
from .sellthrough import FittedModel, Observations, Prediction

TRAINING_WINDOW = timedelta(days=120)
MAX_REFERENCE_AGE = timedelta(days=30)  # older published prices are not shown as current


@dataclass(frozen=True)
class Quote:
    card_id: int
    price: PriceEstimate
    sell_through: Prediction


def price_card(conn: psycopg.Connection, card_id: int, now: datetime) -> PriceEstimate:
    sales = [Sale(float(p), t) for p, t in conn.execute(
        """SELECT price, ended_at FROM listings
           WHERE card_id=%s AND outcome='sold' AND ended_at > %s AND currency='USD'""",
        (card_id, now - timedelta(days=90)))]
    ref = conn.execute(
        """SELECT market FROM reference_prices WHERE card_id=%s AND currency='USD' AND market > 0
             AND as_of > %s
           ORDER BY (variant = 'normal') DESC, market ASC LIMIT 1""",
        (card_id, now - MAX_REFERENCE_AGE)).fetchone()
    return estimate_price(sales, now, float(ref[0]) if ref else None)


def load_observations(
    conn: psycopg.Connection, as_of: datetime, card_id: int | None = None
) -> tuple[Observations, np.ndarray]:
    """Listings as they were known at `as_of`; later sales count as still active.

    Returns the observations and each listing's start time (unix seconds).
    """
    rows = conn.execute(
        """WITH l AS (
             SELECT * FROM listings
             WHERE first_seen_at < %(t)s AND listed_at > %(start)s AND currency='USD' AND price > 0
               AND (%(card)s::bigint IS NULL OR card_id = %(card)s))
           SELECT l.card_id, l.price, l.listed_at, l.first_seen_at,
                  LEAST(COALESCE(l.ended_at, l.last_seen_at), %(t)s),
                  l.outcome = 'sold' AND l.ended_at <= %(t)s,
                  (SELECT count(*) FROM listings o WHERE o.card_id = l.card_id
                     AND o.listed_at <= l.listed_at AND o.listing_id <> l.listing_id
                     AND COALESCE(o.ended_at, o.last_seen_at) > l.listed_at)
           FROM l""",
        {"t": as_of, "start": as_of - TRAINING_WINDOW, "card": card_id}).fetchall()
    reference = {c: price_card(conn, c, as_of).value for c in {r[0] for r in rows}}
    rows = [r for r in rows if reference[r[0]]]
    day = lambda a, b: max((b - a).total_seconds() / 86400, 0.0)  # noqa: E731
    obs = Observations(
        card=np.array([r[0] for r in rows], dtype=np.int64),
        price=np.array([float(r[1]) for r in rows]),
        reference=np.array([reference[r[0]] for r in rows], dtype=float),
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


def quote(conn: psycopg.Connection, card_id: int, now: datetime | None = None) -> Quote:
    now = now or datetime.now(timezone.utc)
    refresh(conn, card_id)
    price = price_card(conn, card_id, now)
    if price.value is None:
        return Quote(card_id, price, Prediction(None, reason="no_price"))
    model = latest_model(conn)
    if model is None:
        return Quote(card_id, price, Prediction(None, reason="no_validated_model"))
    history, _ = load_observations(conn, now, card_id)
    supply = conn.execute(
        "SELECT count(*) FROM listings WHERE card_id=%s AND outcome='active'", (card_id,)).fetchone()[0]
    return Quote(card_id, price, model.predict(history, price.value, price.value, supply))
