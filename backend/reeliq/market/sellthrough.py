"""Seven-day sell-through model.

A Weibull proportional-hazards survival model with a gamma-distributed
liquidity effect per card, fitted by marginal likelihood on observed listings.

Why survival analysis: most listings we watch have not sold *yet*. Treating them
as failures understates demand and dropping them overstates it. Censoring uses
exactly what is known. Listings first seen part-way through their life enter the
risk set at that age (delayed entry), which avoids over-counting slow sellers.

For listing i of card c:
    hazard(t) = z_c * k * lam^k * t^(k-1) * exp(x_i . beta),   z_c ~ Gamma(a, a)

The gamma effect is conjugate, so a card's posterior after D sales and total
exposure H is Gamma(a + D, a + H), and P(sell within 7 days) is closed-form.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass

import numpy as np
from scipy.optimize import minimize
from scipy.special import gammaln
from scipy.stats import gamma as gamma_dist

HORIZON_DAYS = 7.0
FEATURES = ("log_price_ratio", "log_reference_price", "log_supply")

MIN_FIT_LISTINGS = 200
MIN_FIT_SALES = 40
MIN_FIT_CARDS = 10
MIN_CARD_LISTINGS = 5
MIN_CARD_SALES = 2
MAX_INTERVAL_WIDTH = 0.55
RIDGE = 0.5
MIN_DURATION = 0.02


@dataclass(frozen=True)
class Observations:
    """Column arrays, one row per listing. Durations are days since listing."""

    card: np.ndarray      # integer card ids
    price: np.ndarray
    reference: np.ndarray  # estimated selling price at the time of listing
    supply: np.ndarray     # competing active listings
    entry: np.ndarray      # age when first observed
    exit: np.ndarray       # age at sale, or when last observed
    sold: np.ndarray       # bool

    def __len__(self) -> int:
        return len(self.card)

    def subset(self, mask: np.ndarray) -> "Observations":
        return Observations(*(getattr(self, f)[mask] for f in self.__dataclass_fields__))


@dataclass(frozen=True)
class Prediction:
    probability: float | None
    low: float | None = None
    high: float | None = None
    listings: int = 0
    sales: int = 0
    reason: str | None = None  # set when probability is None


@dataclass(frozen=True)
class FittedModel:
    log_lam: float
    log_k: float
    beta: tuple[float, ...]
    log_a: float
    center: tuple[float, ...]

    def to_dict(self) -> dict:
        return asdict(self)

    @staticmethod
    def from_dict(d: dict) -> "FittedModel":
        return FittedModel(d["log_lam"], d["log_k"], tuple(d["beta"]), d["log_a"], tuple(d["center"]))

    def _exposure(self, x: np.ndarray, t0, t1) -> np.ndarray:
        k, lam = np.exp(self.log_k), np.exp(self.log_lam)
        eta = (x - np.array(self.center)) @ np.array(self.beta)
        return np.exp(eta) * ((lam * np.asarray(t1)) ** k - (lam * np.asarray(t0)) ** k)

    def predict(
        self, history: Observations, price: float, reference: float, supply: int
    ) -> Prediction:
        """Probability that a new listing at `price` sells within seven days."""
        n, d = len(history), int(history.sold.sum()) if len(history) else 0
        if n < MIN_CARD_LISTINGS or d < MIN_CARD_SALES:
            return Prediction(None, listings=n, sales=d, reason="insufficient_card_history")
        a = np.exp(self.log_a)
        shape = a + d
        rate = a + self._exposure(design(history), history.entry, _exit(history)).sum()
        x = _features(np.array([price]), np.array([reference]), np.array([supply]))
        h = float(self._exposure(x, 0.0, HORIZON_DAYS)[0])
        p = 1.0 - (rate / (rate + h)) ** shape
        z = gamma_dist.ppf([0.1, 0.9], shape, scale=1.0 / rate)
        low, high = (float(v) for v in 1.0 - np.exp(-z * h))
        if high - low > MAX_INTERVAL_WIDTH:
            return Prediction(None, low, high, n, d, reason="estimate_too_uncertain")
        return Prediction(float(p), low, high, n, d)


def _features(price, reference, supply) -> np.ndarray:
    return np.column_stack([np.log(price / reference), np.log(reference), np.log1p(supply)])


def design(obs: Observations) -> np.ndarray:
    return _features(obs.price, obs.reference, obs.supply)


def _exit(obs: Observations) -> np.ndarray:
    return np.maximum(obs.exit, obs.entry + MIN_DURATION)


class InsufficientData(ValueError):
    pass


def fit(obs: Observations) -> FittedModel:
    cards, idx = np.unique(obs.card, return_inverse=True)
    if len(obs) < MIN_FIT_LISTINGS or obs.sold.sum() < MIN_FIT_SALES or len(cards) < MIN_FIT_CARDS:
        raise InsufficientData(
            f"{len(obs)} listings, {int(obs.sold.sum())} sales, {len(cards)} cards"
        )
    raw = design(obs)
    center = raw.mean(axis=0)
    x, t0, t1 = raw - center, obs.entry, _exit(obs)
    sold = obs.sold.astype(float)
    events = np.bincount(idx, weights=sold)

    def negative_log_likelihood(theta: np.ndarray) -> float:
        log_lam, log_k, log_a, beta = theta[0], theta[1], theta[2], theta[3:]
        k, a, eta = np.exp(log_k), np.exp(log_a), x @ beta
        exposure = np.exp(eta) * (
            np.exp(k * (log_lam + np.log(t1)))
            - np.where(t0 > 0, np.exp(k * (log_lam + np.log(np.maximum(t0, 1e-12)))), 0.0)
        )
        log_hazard = log_k + k * log_lam + (k - 1) * np.log(t1) + eta
        total = np.bincount(idx, weights=exposure)
        ll = (sold * log_hazard).sum() + (
            a * log_a - gammaln(a) + gammaln(a + events) - (a + events) * np.log(a + total)
        ).sum()
        return -ll + RIDGE * float(beta @ beta)

    start = np.concatenate([[np.log(max(sold.sum(), 1) / (t1 - t0).sum()), 0.0, 0.0], np.zeros(x.shape[1])])
    bounds = [(-12, 5), (-2, 1.5), (-3, 5)] + [(-10, 10)] * x.shape[1]
    res = minimize(negative_log_likelihood, start, method="L-BFGS-B", bounds=bounds)
    if not np.isfinite(res.fun):
        raise InsufficientData("likelihood did not converge")
    return FittedModel(
        float(res.x[0]), float(res.x[1]), tuple(map(float, res.x[3:])), float(res.x[2]),
        tuple(map(float, center)),
    )


def evaluate(model: FittedModel, history: Observations, holdout: Observations) -> dict:
    """Out-of-sample Brier score against always predicting the base rate.

    Only holdout listings watched from the start whose seven-day outcome is known
    are scored. The caller must pass history that predates the holdout.
    """
    fresh = holdout.entry < 1.0
    known = fresh & ((holdout.sold & (holdout.exit <= HORIZON_DAYS)) | (holdout.exit >= HORIZON_DAYS))
    test = holdout.subset(known)
    outcome = test.sold & (test.exit <= HORIZON_DAYS)
    past = history.subset(
        (history.entry < 1.0)
        & ((history.sold & (history.exit <= HORIZON_DAYS)) | (history.exit >= HORIZON_DAYS))
    )
    base = float((past.sold & (past.exit <= HORIZON_DAYS)).mean()) if len(past) else 0.5
    p, y = [], []
    for i in range(len(test)):
        own = history.subset(history.card == test.card[i])
        pred = model.predict(own, test.price[i], test.reference[i], int(test.supply[i]))
        if pred.probability is not None:
            p.append(pred.probability)
            y.append(float(outcome[i]))
    if not p:
        return {"scored": 0, "brier": None, "baseline_brier": None, "accepted": False}
    p_arr, y_arr = np.array(p), np.array(y)
    brier = float(((p_arr - y_arr) ** 2).mean())
    baseline = float(((base - y_arr) ** 2).mean())
    return {
        "scored": len(p), "brier": brier, "baseline_brier": baseline,
        "mean_predicted": float(p_arr.mean()), "observed_rate": float(y_arr.mean()),
        "accepted": len(p) >= 30 and brier < baseline,
    }
