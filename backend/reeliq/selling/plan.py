"""What to ask for a card, and the words to list it with. Every suggested price is one real buyers have paid
or a marketplace has published; with neither, nothing is suggested."""
from __future__ import annotations

import html
import re
from datetime import datetime, timezone

import psycopg

from ..market.service import quote
from . import ebay

TITLE_LIMIT = 80
CONDITIONS = ("Near mint or better", "Excellent", "Very good", "Poor")


def _card(conn: psycopg.Connection, card_id: int) -> dict | None:
    row = conn.execute("SELECT game, name, set_name, number, printed_total, year, image_url FROM cards WHERE id=%s", (card_id,)).fetchone()
    return row and dict(zip(("game", "name", "set", "number", "total", "year", "image"), row))


def title(card: dict, grade: str) -> str:
    """Most searched words first, so that shortening loses the least."""
    number = f"{card['number']}/{card['total']}" if card["number"] and card["total"] else card["number"]
    game = {"pokemon": "Pokemon", "mtg": "MTG", "yugioh": "Yu-Gi-Oh"}.get(card["game"], "")
    text = " ".join(filter(None, (card["name"], number, grade)))
    for extra in (card["set"], game):
        if extra and extra.lower() not in text.lower() and len(text) + len(extra) + 1 <= TITLE_LIMIT:
            text += f" {extra}"
    return text[:TITLE_LIMIT].strip()


def description(card: dict, grade: str) -> str:
    about = ", ".join(filter(None, (card["name"], card["set"], card["number"] and f"number {card['number']}")))
    state = f"Professionally graded {grade}." if grade else "Ungraded."
    return f"{about}. {state} You will receive the exact card in the photos."


def plan(conn: psycopg.Connection, card_id: int, grade: str = "") -> dict | None:
    card = _card(conn, card_id)
    if not card:
        return None
    now = datetime.now(timezone.utc)
    market = quote(conn, card_id, now, grade).price
    if market.basis == "sold_comps":
        options = [("quick", market.low), ("fair", market.value), ("patient", market.high)]
        options = [o for i, o in enumerate(options) if o[1] not in [p[1] for p in options[:i]]]
    else:
        options = [("fair", market.value)] if market.value else []
    return {
        "title": title(card, grade), "description": description(card, grade),
        "basis": market.basis, "comps": market.comps,
        "options": [{"key": k, "price": p, "sell_7d": quote(conn, card_id, now, grade, p).sell_through.probability}
                    for k, p in options],
    }


def tag(card_id: int, grade: str) -> str:
    """Kept in the listing's private SKU field, so eBay itself remembers which card a listing is for."""
    return f"reeliq:{card_id}:{grade}"[:50]


def read_tag(sku: str | None) -> tuple[int, str] | None:
    m = re.fullmatch(r"reeliq:(\d+):(.*)", sku or "")
    return (int(m[1]), m[2]) if m else None


def ebay_details(card: dict) -> tuple[str, dict[str, str]]:
    """eBay category and item specifics."""
    if card["game"] == "sports":
        sport = re.match(r"(\w+) Cards", card["set"] or "")
        return ebay.SPORTS_CARDS, {"Sport": sport[1] if sport else "", "Player/Athlete": card["name"],
                                   "Set": card["set"] or "", "Card Number": card["number"] or ""}
    return ebay.GAME_CARDS, {"Game": ebay.GAMES.get(card["game"], "Other"), "Card Name": card["name"],
                             "Set": card["set"] or "", "Card Number": card["number"] or ""}


def as_html(text: str) -> str:
    return html.escape(text).replace("\n", "<br>")
