"""Estimator tests. Simulated listings here only check the maths: they are drawn
from a known process so we can confirm the fit recovers it. The app never uses them."""
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest

from reeliq.market.pricing import Sale, estimate_price
from reeliq.market.sellthrough import FittedModel, InsufficientData, Observations, evaluate, fit

NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)
K, LAM, A, BETA = 0.9, 0.06, 2.0, np.array([-3.0, -0.2, -0.3])


def simulate(rng, n_cards=80, per_card=30, frailty=None):
    card = np.repeat(np.arange(n_cards), per_card)
    n = len(card)
    z = rng.gamma(A, 1 / A, n_cards) if frailty is None else frailty
    reference = np.exp(rng.normal(3, 1, n_cards))[card]
    price = reference * np.exp(rng.normal(0.05, 0.2, n))
    supply = rng.poisson(12, n)
    x = np.column_stack([np.log(price / reference), np.log(reference) - 3, np.log1p(supply) - 2.5])
    t = (rng.exponential(size=n) / (z[card] * np.exp(x @ BETA))) ** (1 / K) / LAM
    entry = np.where(rng.random(n) < 0.3, rng.uniform(0, 20, n), 0.0)
    limit = entry + rng.uniform(8, 45, n)
    seen = t > entry  # listings sold before we first looked are never observed
    obs = Observations(card, price, reference, supply, entry, np.minimum(t, limit), t <= limit)
    return obs.subset(seen), z


def test_fit_recovers_known_parameters():
    obs, _ = simulate(np.random.default_rng(1))
    m = fit(obs)
    assert np.exp(m.log_k) == pytest.approx(K, abs=0.1)
    assert m.beta[0] == pytest.approx(BETA[0], abs=0.5)
    assert np.exp(m.log_a) == pytest.approx(A, rel=0.5)


def test_predictions_are_calibrated_and_beat_the_base_rate():
    rng = np.random.default_rng(2)
    history, z = simulate(rng)
    holdout, _ = simulate(rng, frailty=z)
    # Same cards need the same reference level for a fair holdout.
    ref = {c: r for c, r in zip(history.card, history.reference)}
    ratio = holdout.price / holdout.reference
    fixed = np.array([ref.get(c, 20.0) for c in holdout.card])
    holdout = Observations(holdout.card, ratio * fixed, fixed, holdout.supply,
                           holdout.entry, holdout.exit, holdout.sold)
    r = evaluate(fit(history), history, holdout)
    assert r["accepted"], r
    assert abs(r["mean_predicted"] - r["observed_rate"]) < 0.06


def test_cheaper_listing_is_more_likely_to_sell():
    obs, _ = simulate(np.random.default_rng(3))
    m = fit(obs)
    own = obs.subset(obs.card == obs.card[0])
    ref = float(own.reference[0])
    cheap, dear = (m.predict(own, ref * f, ref, 12) for f in (0.85, 1.2))
    assert cheap.probability > dear.probability


def test_reports_na_without_enough_evidence():
    obs, _ = simulate(np.random.default_rng(4))
    m = fit(obs)
    few = obs.subset(np.flatnonzero(obs.card == 0)[:3])
    p = m.predict(few, 10, 10, 5)
    assert p.probability is None and p.reason == "insufficient_card_history"
    with pytest.raises(InsufficientData):
        fit(obs.subset(np.arange(50)))


def test_model_round_trips_through_json():
    m = FittedModel(-2.0, 0.1, (1.0, 2.0, 3.0), 0.5, (0.0, 1.0, 2.0))
    assert FittedModel.from_dict(m.to_dict()) == m


def test_price_uses_sales_and_ignores_outliers():
    sales = [Sale(p, NOW - timedelta(days=d)) for p, d in [(100, 2), (104, 5), (98, 9), (101, 20), (900, 1)]]
    e = estimate_price(sales, NOW, reference=50)
    assert e.basis == "sold_comps" and 97 < e.value < 105 and e.comps == 4


def test_price_falls_back_then_na():
    assert estimate_price([], NOW, 12.5).basis == "market_reference"
    assert estimate_price([], NOW).value is None
