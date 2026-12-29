"""Estimate a realistic selling price from completed sales.

Order of preference:
  1. sold_comps        recency-weighted median of completed sales (verified data)
  2. market_reference  a price published by a marketplace or catalog
  3. none              reported as N/A; asking prices alone are never used
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

import numpy as np

HALF_LIFE_DAYS = 21.0
WINDOW_DAYS = 90.0
MIN_SOLD_COMPS = 3


@dataclass(frozen=True)
class Sale:
    price: float
    sold_at: datetime


@dataclass(frozen=True)
class PriceEstimate:
    value: float | None
    basis: str  # sold_comps | market_reference | any_service_reference | none
    comps: int = 0
    low: float | None = None
    high: float | None = None


def weighted_quantile(values: np.ndarray, weights: np.ndarray, q: float) -> float:
    order = np.argsort(values)
    v, w = values[order], weights[order]
    cum = (np.cumsum(w) - 0.5 * w) / w.sum()
    return float(np.interp(q, cum, v))


def estimate_price(
    sales: list[Sale], now: datetime, reference: float | None = None
) -> PriceEstimate:
    pairs = [(s.price, (now - s.sold_at).total_seconds() / 86400) for s in sales]
    pairs = [(p, a) for p, a in pairs if p > 0 and 0 <= a <= WINDOW_DAYS]
    if len(pairs) >= MIN_SOLD_COMPS:
        logp = np.log([p for p, _ in pairs])
        age = np.array([a for _, a in pairs])
        # Lots, graded copies and mis-identified items show up as log-price outliers.
        med = np.median(logp)
        mad = 1.4826 * np.median(np.abs(logp - med))
        keep = np.abs(logp - med) <= 3 * max(mad, 0.10)
        logp, w = logp[keep], 0.5 ** (age[keep] / HALF_LIFE_DAYS)
        if len(logp) >= MIN_SOLD_COMPS:
            lo, mid, hi = (np.exp(weighted_quantile(logp, w, q)) for q in (0.2, 0.5, 0.8))
            return PriceEstimate(round(mid, 2), "sold_comps", len(logp), round(lo, 2), round(hi, 2))
    if reference and reference > 0:
        return PriceEstimate(round(reference, 2), "market_reference")
    return PriceEstimate(None, "none", len(pairs))
