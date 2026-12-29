"""Linking an account, posting, tracking and changing listings, against a stand-in for eBay."""
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg_pool import ConnectionPool

from reeliq.config import settings
from reeliq.selling import ebay, routes
from reeliq.selling.plan import description, plan, read_tag, tag, title
from fake_ebay import NS, FakeEbay
from test_pipeline import add_cards, conn, sale  # noqa: F401


@pytest.fixture
def shop(conn, monkeypatch):  # noqa: F811
    fake = FakeEbay()
    for k, v in {"ebay_client_id": "id", "ebay_client_secret": "secret", "ebay_redirect_name": "runame", "secret_key": "k" * 40,
                 "ebay_api_url": fake.url, "ebay_auth_url": fake.url}.items():
        monkeypatch.setattr(settings, k, v)
    ebay._codes.clear()
    app = FastAPI()
    app.include_router(routes.router)
    pool = ConnectionPool(settings.database_url, min_size=1, open=True, kwargs={"options": "-c search_path=reeliq_pytest,public"})
    app.state.pool = pool
    client = TestClient(app, base_url="https://test", follow_redirects=False)
    [card] = add_cards(conn, 1)
    yield client, fake, card
    pool.close()
    fake.server.shutdown()


def link(client):
    consent = client.get("/v1/ebay/link").headers["location"]
    state = consent.split("state=")[1]
    return client.get(f"/v1/ebay/callback?code=ok&state={state}").headers["location"]


def photo(size=900):
    noise = np.random.default_rng(0).integers(0, 255, (size, size * 5 // 7, 3), np.uint8)
    return ("photos", ("front.jpg", cv2.imencode(".jpg", noise)[1].tobytes(), "image/jpeg"))


def form(card, **changes):
    return {"card_id": card, "price": 200, "title": "Card 0 1/99 PSA 10", "description": "Nice & <b>clean</b>",
            "postal_code": "10001", "postage": 5, "grade": "PSA 10", "cert": "12345678", **changes}


def test_linking_needs_the_browser_that_asked(shop):
    client, _, _ = shop
    state = client.get("/v1/ebay/link").headers["location"].split("state=")[1]
    client.cookies.clear()
    assert "cancelled" in client.get(f"/v1/ebay/callback?code=ok&state={state}").headers["location"]
    assert client.get("/v1/ebay").json()["user"] is None
    assert "linked" in link(client)
    assert client.get("/v1/ebay").json()["user"] == "card_seller"


def test_token_is_encrypted_and_removed_on_unlink(shop, conn):  # noqa: F811
    client, _, _ = shop
    link(client)
    stored, session = conn.execute("SELECT token, session_hash FROM linked_accounts").fetchone()
    assert b"refresh" not in bytes(stored) and client.cookies["reeliq_session"] != session
    conn.commit()
    client.post("/v1/ebay/unlink")
    assert conn.execute("SELECT count(*) FROM linked_accounts").fetchone()[0] == 0


def test_post_track_reprice_and_end(shop):
    client, fake, card = shop
    link(client)
    posted = client.post("/v1/ebay/listings", data=form(card), files=[photo(), photo()])
    assert posted.status_code == 200, posted.text
    item = next(root for name, root in fake.calls if name == "AddFixedPriceItem").find("e:Item", NS)
    codes = {d.findtext("e:Name", None, NS): (d.findtext("e:Value", None, NS), d.findtext("e:AdditionalInfo", None, NS))
             for d in item.iter(f"{{{NS['e']}}}ConditionDescriptor")}
    assert item.findtext("e:ConditionID", None, NS) == "2750"
    assert codes == {"27501": ("A1", None), "27502": ("G10", None), "27503": (None, "12345678")}
    assert len(list(item.iter(f"{{{NS['e']}}}PictureURL"))) == 2
    assert "&lt;b&gt;" in item.findtext("e:Description", None, NS)
    [listed] = client.get("/v1/ebay").json()["listings"]
    assert (listed["price"], listed["card"]["id"], listed["grade"], listed["status"], listed["watchers"]) == (200, card, "PSA 10", "active", 3)
    number = posted.json()["id"]
    assert client.post(f"/v1/ebay/listings/{number}/price", json={"price": 180}).status_code == 200
    assert client.get("/v1/ebay").json()["listings"][0]["price"] == 180
    client.post(f"/v1/ebay/listings/{number}/end")
    assert client.get("/v1/ebay").json()["listings"][0]["status"] == "unsold"
    fake.listings[number]["status"] = "sold"
    [sold] = client.get("/v1/ebay").json()["listings"]
    assert sold["status"] == "sold" and sold["ended_at"].startswith("2026-12-28")


def test_ungraded_listing_states_its_condition(shop):
    client, fake, card = shop
    link(client)
    assert client.post("/v1/ebay/listings", data=form(card, grade="", cert=""), files=[photo()]).status_code == 422
    assert client.post("/v1/ebay/listings", data=form(card, grade="", cert="", condition="Excellent"), files=[photo()]).status_code == 200
    item = next(root for name, root in fake.calls if name == "AddFixedPriceItem").find("e:Item", NS)
    assert item.findtext("e:ConditionID", None, NS) == "4000"


@pytest.mark.parametrize("changes, size, word", [
    ({"price": 0}, 900, "price"), ({"postal_code": "abc"}, 900, "ZIP"), ({}, 300, "500 pixels"), ({"grade": "HGA 10"}, 900, "HGA 10"),
])
def test_mistakes_get_a_plain_explanation_and_post_nothing(shop, changes, size, word):
    client, fake, card = shop
    link(client)
    r = client.post("/v1/ebay/listings", data=form(card, **changes), files=[photo(size)])
    assert r.status_code == 422 and word in r.json()["detail"]
    assert not fake.listings


def test_ebays_own_reason_is_passed_on(shop):
    client, fake, card = shop
    link(client)
    fake.refuse = "You have reached your selling limit."
    r = client.post("/v1/ebay/listings", data=form(card), files=[photo()])
    assert r.status_code == 422 and "selling limit" in r.json()["detail"]
    assert client.get("/v1/ebay").json()["problem"] == "You have reached your selling limit."


def test_nothing_happens_without_a_linked_account(shop):
    client, fake, card = shop
    assert client.post("/v1/ebay/listings", data=form(card), files=[photo()]).status_code == 401
    assert client.post("/v1/ebay/listings/1/end").status_code == 401
    assert not fake.calls


def test_suggested_prices_come_from_real_sales(conn):  # noqa: F811
    [card] = add_cards(conn, 1)
    now = datetime.now(timezone.utc)
    assert plan(conn, card, "PSA 10")["options"] == []
    for i, price in enumerate([80, 90, 100, 110, 125]):
        sale(conn, i, card, "PSA 10", price, now - timedelta(days=2))
    p = plan(conn, card, "PSA 10")
    assert [o["key"] for o in p["options"]] == ["quick", "fair", "patient"] and p["comps"] == 5
    quick, fair, patient = (o["price"] for o in p["options"])
    assert 80 <= quick < fair == 100 < patient <= 125
    assert all(o["sell_7d"] is None for o in p["options"])  # no validated model yet


def test_titles_fit_and_lead_with_what_buyers_search():
    card = {"game": "pokemon", "name": "Charizard", "set": "Base Set", "number": "4", "total": "102", "year": None}
    assert title(card, "PSA 10") == "Charizard 4/102 PSA 10 Base Set Pokemon"
    assert len(title({**card, "name": "Extremely Long Name " * 5}, "PSA 10")) <= 80
    assert "graded PSA 10" in description(card, "PSA 10")
    assert read_tag(tag(7, "CGC 10 Pristine")) == (7, "CGC 10 Pristine") and read_tag("my own sku") is None
