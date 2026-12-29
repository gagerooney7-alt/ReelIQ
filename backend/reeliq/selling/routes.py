"""Selling endpoints: price plan, linking an eBay account, and the seller's own listings."""
from __future__ import annotations

import re
from typing import Annotated

import cv2
import httpx
import numpy as np
from fastapi import APIRouter, Body, Cookie, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import RedirectResponse

from ..market.service import quote
from . import accounts, ebay
from .plan import CONDITIONS, _card, as_html, ebay_details, plan, read_tag, tag

router = APIRouter()
Session = Annotated[str | None, Cookie(alias="reeliq_session")]
MAX_PHOTOS, MAX_PHOTO_BYTES = 6, 12_000_000
MIN_PRICE, MAX_PRICE = 0.99, 100_000


def _seller(conn, session: str | None) -> ebay.Seller:
    account = accounts.linked(conn, session) if accounts.available() else None
    if not account:
        raise HTTPException(401, "Link your eBay account first.")
    return ebay.Seller(account[1])


def _try(action):
    """Show the seller eBay's own explanation when it refuses something."""
    try:
        return action()
    except ebay.EbayError as e:
        raise HTTPException(422, str(e)) from None
    except (httpx.HTTPError, KeyError, ValueError):
        raise HTTPException(502, "eBay is not answering right now. Nothing was changed. Try again shortly.") from None


@router.get("/v1/cards/{card_id}/sell")
def sell_plan(request: Request, card_id: int, grade: str = "") -> dict:
    with request.app.state.pool.connection() as conn:
        result = plan(conn, card_id, grade)
    if result is None:
        raise HTTPException(404)
    return result


@router.get("/v1/ebay/link")
def link_ebay(session: Session = None) -> RedirectResponse:
    if not accounts.available():
        raise HTTPException(503, "eBay linking is not set up on this server.")
    session = session or accounts.new_session()
    reply = RedirectResponse(ebay.consent_url(accounts.make_state(session)), 303)
    reply.set_cookie("reeliq_session", session, max_age=400 * 86400, httponly=True, secure=True, samesite="lax")
    return reply


@router.get("/v1/ebay/callback")
def ebay_callback(request: Request, state: str = "", code: str = "", session: Session = None) -> RedirectResponse:
    if not accounts.available() or not code or not accounts.check_state(state, session):
        return RedirectResponse("/?ebay=cancelled#selling", 303)
    try:
        token = ebay.exchange(code)
        user = ebay.Seller(token).user()
    except (ebay.EbayError, httpx.HTTPError, KeyError):
        return RedirectResponse("/?ebay=failed#selling", 303)
    with request.app.state.pool.connection() as conn:
        accounts.link(conn, session, user, token)
    return RedirectResponse("/?ebay=linked#selling", 303)


@router.post("/v1/ebay/unlink")
def unlink_ebay(request: Request, session: Session = None) -> dict:
    if session:
        with request.app.state.pool.connection() as conn:
            accounts.unlink(conn, session)
    return {"linked": False}


@router.get("/v1/ebay")
def ebay_status(request: Request, session: Session = None) -> dict:
    """Whether eBay is linked and, if so, everything the seller has listed with today's market price beside it."""
    status = {"available": accounts.available(), "user": None, "listings": [], "problem": None}
    if not status["available"]:
        return status
    with request.app.state.pool.connection() as conn:
        account = accounts.linked(conn, session)
        if not account:
            return status
        status["user"] = account[0]
        try:
            listings = ebay.Seller(account[1]).listings()
        except ebay.EbayError as e:
            return {**status, "problem": str(e)}
        except (httpx.HTTPError, ValueError):
            return {**status, "problem": "eBay is not answering right now."}
        for item in listings:
            card = read_tag(item.pop("tag"))
            known = card and _card(conn, card[0])
            item["card"] = {"id": card[0], **{k: known[k] for k in ("name", "game", "set", "number", "image")}} if known else None
            item["grade"] = card[1] if known else None
            market = quote(conn, card[0], grade=card[1]).price if known and item["status"] == "active" else None
            # A guide value that ignores who graded the card is too rough to judge someone's price by.
            item["market"] = market.value if market and market.basis != "any_service_reference" else None
    return {**status, "listings": listings}


def _photo(data: bytes) -> bytes:
    """Re-encode, which also removes the location a phone stores inside each photo."""
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR) if len(data) <= MAX_PHOTO_BYTES else None
    if image is None:
        raise HTTPException(422, "One of the photos could not be read. Try another one.")
    h, w = image.shape[:2]
    if max(h, w) < 500:
        raise HTTPException(422, "eBay needs photos at least 500 pixels long. Take a closer photo.")
    if max(h, w) > 1600:
        image = cv2.resize(image, None, fx=1600 / max(h, w), fy=1600 / max(h, w), interpolation=cv2.INTER_AREA)
    return cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 88])[1].tobytes()


def _price(value: float) -> float:
    if not MIN_PRICE <= value <= MAX_PRICE:
        raise HTTPException(422, f"Enter a price from ${MIN_PRICE} to ${MAX_PRICE:,}.")
    return round(value, 2)


@router.post("/v1/ebay/listings")
def post_listing(
    request: Request, photos: Annotated[list[UploadFile], File()], card_id: Annotated[int, Form()],
    price: Annotated[float, Form()], title: Annotated[str, Form(min_length=5, max_length=80)],
    description: Annotated[str, Form(min_length=1, max_length=4000)], postal_code: Annotated[str, Form()],
    postage: Annotated[float, Form(ge=0, le=100)] = 0.0, grade: Annotated[str, Form(max_length=30)] = "",
    cert: Annotated[str | None, Form(max_length=20)] = None, condition: Annotated[str | None, Form()] = None,
    session: Session = None,
) -> dict:
    """Publishes a real listing. The app only calls this after the seller has reviewed it and confirmed."""
    price = _price(price)
    if not re.fullmatch(r"\d{5}", postal_code):
        raise HTTPException(422, "Enter your 5-digit ZIP code.")
    if not grade and condition not in CONDITIONS:
        raise HTTPException(422, "Choose the card's condition.")
    if not 1 <= len(photos) <= MAX_PHOTOS:
        raise HTTPException(422, f"Add 1 to {MAX_PHOTOS} photos.")
    images = [_photo(p.file.read(MAX_PHOTO_BYTES + 1)) for p in photos]
    with request.app.state.pool.connection() as conn:
        card = _card(conn, card_id)
        if not card:
            raise HTTPException(404)
        category, specifics = ebay_details(card)

        def post():
            seller = _seller(conn, session)
            return seller.post(
                title=title, description=as_html(description), price=price, postage=postage, postal_code=postal_code,
                category=category, condition=seller.condition(category, grade, cert, condition), specifics=specifics,
                photos=images, tag=tag(card_id, grade))
        number = _try(post)
    return {"id": number, "url": f"https://www.ebay.com/itm/{number}"}


@router.post("/v1/ebay/listings/{item_id}/price")
def change_price(request: Request, item_id: str, price: Annotated[float, Body(embed=True)], session: Session = None) -> dict:
    price = _price(price)
    with request.app.state.pool.connection() as conn:
        _try(lambda: _seller(conn, session).reprice(item_id, price))
    return {"price": price}


@router.post("/v1/ebay/listings/{item_id}/end")
def end_listing(request: Request, item_id: str, session: Session = None) -> dict:
    with request.app.state.pool.connection() as conn:
        _try(lambda: _seller(conn, session).end(item_id))
    return {"status": "unsold"}
