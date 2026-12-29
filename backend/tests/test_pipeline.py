"""Listing tracker -> training -> quote, against a throwaway database."""
from datetime import datetime, timedelta, timezone

import numpy as np
import psycopg
import pytest

from reeliq.catalog.base import CatalogCard, ReferencePrice
from reeliq.config import settings
from reeliq.db import migrate, upsert_cards
from reeliq.market.ebay import outcome, title_matches, track
from reeliq.market.service import load_observations, quote
from reeliq.market.train import train
from reeliq.recognize import FEATURES, CardText, features, probabilities, read_text, with_lead

NOW = datetime(2026, 6, 1, tzinfo=timezone.utc)


@pytest.fixture
def conn():
    name = "reeliq_pytest"
    try:
        admin = psycopg.connect(settings.database_url, autocommit=True)
        admin.execute(f"DROP SCHEMA IF EXISTS {name} CASCADE")
        admin.execute(f"CREATE SCHEMA {name}")
    except psycopg.Error as e:
        pytest.skip(f"no database: {e}")
    c = psycopg.connect(settings.database_url, options=f"-c search_path={name},public")
    migrate(c)
    yield c
    c.close()
    admin.execute(f"DROP SCHEMA {name} CASCADE")
    admin.close()


def add_cards(conn, n):
    upsert_cards(conn, "test", [CatalogCard(str(i), "test", f"Card {i}", number=str(i + 1), printed_total="99",
                 prices=[ReferencePrice("test", "normal", 10.0 + i, None, NOW)]) for i in range(n)])
    return [r[0] for r in conn.execute("SELECT id FROM cards ORDER BY id")]


def test_title_filter():
    ok = lambda t: title_matches(t, "Charizard", "4", "102")  # noqa: E731
    assert ok("Pokemon Charizard 4/102 Base Set Holo Rare") and ok("CHARIZARD 004/102")
    assert not ok("PSA 9 Charizard 4/102") and not ok("Charizard 14/102") and not ok("Charizard 4/102 proxy")
    assert not ok("Blastoise 4/102") and not ok("Charizard Base Set Holo")
    assert title_matches("Yugioh Dark Magician CT13-EN003 Ultra", "Dark Magician", "CT13-EN003", None)


def test_outcome():
    stock = lambda s, n: {"estimatedAvailabilities": [{"estimatedAvailabilityStatus": s, "estimatedSoldQuantity": n}]}  # noqa: E731
    assert outcome(stock("OUT_OF_STOCK", 1), NOW) == "sold"
    assert outcome(stock("OUT_OF_STOCK", 0), NOW) == "unsold"
    assert outcome(stock("IN_STOCK", 0), NOW) == "active"
    assert outcome({**stock("IN_STOCK", 0), "itemEndDate": "2026-05-30T00:00:00.000Z"}, NOW) == "unsold"
    assert outcome(None, NOW) == "unknown"


def test_tracker_records_a_sale(conn):
    [cid] = add_cards(conn, 1)
    conn.execute("INSERT INTO watched_cards VALUES (%s, %s)", (cid, NOW))

    class Fake:
        live, status = True, "IN_STOCK"

        def search(self, *_):
            return [{"itemId": "a", "title": "Card 0 1/99", "price": {"value": "9.50", "currency": "USD"},
                     "itemCreationDate": "2026-05-31T00:00:00.000Z"}] if self.live else []

        def item(self, _):
            return {"estimatedAvailabilities": [{"estimatedAvailabilityStatus": self.status, "estimatedSoldQuantity": 1}]}

    fake = Fake()
    track(conn, fake, NOW)
    fake.live, fake.status = False, "OUT_OF_STOCK"
    assert track(conn, fake, NOW + timedelta(hours=6))["sold"] == 1
    status, ended = conn.execute("SELECT outcome, ended_at FROM listings").fetchone()
    assert status == "sold" and ended == NOW + timedelta(hours=3)


def test_quote_is_na_until_a_model_is_validated_then_predicts(conn):
    ids = add_cards(conn, 30)
    assert quote(conn, ids[0], NOW).sell_through.reason == "no_validated_model"
    rng = np.random.default_rng(0)
    rate = dict(zip(ids, rng.gamma(1.0, 0.12, len(ids)) + 0.005))
    rows = []
    for i in range(1500):
        c = int(rng.choice(ids))
        start = NOW - timedelta(days=float(rng.uniform(1, 75)))
        end = start + timedelta(days=float(rng.exponential(1 / rate[c])))
        sold = end < NOW
        price = (10 + ids.index(c)) * float(np.exp(rng.normal(0, 0.1)))
        rows.append(("t", str(i), c, price, start, start, end if sold else NOW, end if sold else None, "sold" if sold else "active"))
    conn.cursor().executemany(
        "INSERT INTO listings (source, listing_id, card_id, price, listed_at, first_seen_at, last_seen_at, ended_at, outcome)"
        " VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)", rows)
    metrics = train(conn, NOW)
    assert metrics["accepted"], metrics
    fast, slow = max(rate, key=rate.get), min(rate, key=rate.get)
    q = quote(conn, fast, NOW)
    assert q.price.basis == "sold_comps" and q.sell_through.probability > 0.6
    s = quote(conn, slow, NOW).sell_through
    assert s.probability is None or s.probability < 0.35


def test_history_as_of_a_date_does_not_leak_later_sales(conn):
    [cid] = add_cards(conn, 1)
    conn.execute("INSERT INTO listings (source, listing_id, card_id, price, listed_at, first_seen_at, last_seen_at, ended_at, outcome)"
                 " VALUES ('t','1',%s,10,%s,%s,%s,%s,'sold')", (cid, NOW, NOW, NOW + timedelta(days=5), NOW + timedelta(days=5)))
    obs, _ = load_observations(conn, NOW + timedelta(days=2))
    assert not obs.sold[0] and obs.exit[0] == pytest.approx(2)


def test_unread_number_is_neutral_but_a_different_number_is_evidence_against():
    c = {"name": "Pikachu", "number": "58", "total": "102", "set": "BS", "visual": 0.85}
    unread, right, other = (features(c, CardText(names=["Pikachu"], numbers=n)) for n in ([], [("58", "102")], [("12", "99")]))
    assert unread[5:] == [0, 0, 0, 0] and right[5:] == [1, 0, 0, 1] and other[5:] == [0, 0, 1, 0]


def test_none_of_these_absorbs_weak_candidates():
    x = np.zeros((2, len(FEATURES)))
    x[:, 0] = [1.0, 0.5]
    w = np.eye(len(FEATURES))[0]
    assert probabilities(x, w, 5.0).max() < 0.05


def test_lead_goes_only_to_the_best_artwork_match():
    x = np.zeros((3, len(FEATURES)))
    x[:, 0] = [2.0, 3.5, 0.0]
    x[2, 2] = 1.0  # no artwork indexed
    assert with_lead(x)[:, 1].tolist() == [0.0, 1.5, 0.0]


@pytest.mark.parametrize("lines", [
    [("Karplusan Forest", 0.06), ("R 0314", 0.92), ("BLC EN", 0.95)],
    [("BLCEN", 0.04), ("R0314", 0.07), ("Karplusan Forest", 0.94)],  # run together, and upside down
])
def test_magic_set_code_and_number(monkeypatch, lines):
    box = lambda y: [[0, y * 670 - 9], [90, y * 670 - 9], [90, y * 670 + 9], [0, y * 670 + 9]]  # noqa: E731
    monkeypatch.setattr("reeliq.recognize._ocr", lambda: lambda _: ([(box(y), t, 0.99) for t, y in lines], None))
    text = read_text(np.zeros((670, 480, 3), np.uint8), upright=False)
    card = {"name": "Karplusan Forest", "number": "314", "total": None, "set": "BLC", "visual": None}
    assert dict(zip(FEATURES, features(card, text)))["name_and_number"] == 1.0
    assert dict(zip(FEATURES, features({**card, "set": "DMU"}, text)))["name_and_number"] == 0.0
