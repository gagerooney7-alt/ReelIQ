"""Fit and validate the sell-through model:  python -m reeliq.market.train

Validation is out-of-time: fit on what was known two weeks ago, score on listings
created since. A model that does not beat the base rate is stored but never used.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import psycopg
from psycopg.types.json import Jsonb

from ..config import settings
from .sellthrough import InsufficientData, evaluate, fit
from .service import load_observations

HOLDOUT = timedelta(days=14)


def train(conn: psycopg.Connection, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    cutoff = now - HOLDOUT
    past, _ = load_observations(conn, cutoff)
    everything, started = load_observations(conn, now)
    try:
        metrics = evaluate(fit(past), past, everything.subset(started >= cutoff.timestamp()))
        final = fit(everything)
    except InsufficientData as e:
        return {"accepted": False, "reason": f"insufficient_data: {e}"}
    conn.execute("INSERT INTO model_fits (params, metrics, accepted) VALUES (%s, %s, %s)",
                 (Jsonb(final.to_dict()), Jsonb(metrics), metrics["accepted"]))
    conn.commit()
    return metrics


if __name__ == "__main__":
    with psycopg.connect(settings.database_url) as connection:
        print(train(connection))
