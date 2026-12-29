"""Tell graded cards apart from ungraded ones, and read what the case says.

The scanner sends each card with a margin around it, because the grade is printed
on a label above the card. The rule that matters most: a card in a grading case is
never reported as an ungraded card, even when its label cannot be read.
"""
from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np
import psycopg

from .labels import Label, parse
from .recognize import CardText, Match, look, ocr_lines, settle, strip_zeros

CARD_W, CARD_H = 480, 670
MARGIN_X, MARGIN_Y = 53, 308  # how much of the surroundings the scanner sends; keep in step with worker.ts
KINDS = ("card", "cased", "case")
# Where the card sits inside a case, as fractions of the case (average of PSA, BGS, CGC, SGC and TAG).
CASE_CARD = (0.112, 0.305, 0.888, 0.952)
CASE_LABEL = 0.27
FLAT = 9.0  # contrast below which a margin is bare table and not worth reading


@dataclass
class Seen:
    match: Match | None
    label: Label | None  # what the case says
    cased: bool          # in a grading case, whether or not its label was read
    turned: bool = False # upside down in the picture, so its top is at the bottom


def _turn(img: np.ndarray) -> np.ndarray:
    return cv2.rotate(img, cv2.ROTATE_180)


def read_label(strip: np.ndarray) -> Label | None:
    gray = cv2.cvtColor(strip, cv2.COLOR_BGR2GRAY)
    if gray.std() < FLAT:
        return None
    return parse([(text, height) for text, _, height in ocr_lines(strip, label=True)])


def label_text(label: Label | None) -> CardText:
    """The label also names the card, which helps when glare hides the card itself."""
    text = CardText()
    for line in label.description if label else ():
        words = [w for w in line.split() if not (w.isdigit() and len(w) == 4)]
        text.names.append(" ".join(w for w in words if not w.startswith("#")))
        text.loose.update(strip_zeros(w[1:]) for w in words if w.startswith("#") and len(w) > 1)
    text.names = [n for n in text.names if len(n) >= 3]
    return text


def find_card(case: np.ndarray) -> np.ndarray:
    """The card inside an upright, flattened case. Falls back to where cards usually sit."""
    h, w = case.shape[:2]
    edges = cv2.dilate(cv2.Canny(cv2.GaussianBlur(case, (5, 5), 0), 30, 90), np.ones((3, 3), np.uint8))
    best, box = 0.0, None
    for c in cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]:
        x, y, cw, ch = cv2.boundingRect(c)
        filled = cv2.contourArea(cv2.convexHull(c)) / (cw * ch)
        if 0.66 < cw / w < 0.9 and 0.55 < ch / h < 0.74 and 0.52 < (y + ch / 2) / h < 0.74 and filled > max(best, 0.9):
            best, box = filled, (x, y, x + cw, y + ch)
    x0, y0, x1, y1 = box or (int(f * s) for f, s in zip(CASE_CARD, (w, h, w, h)))
    return cv2.resize(case[y0:y1, x0:x1], (CARD_W, CARD_H), interpolation=cv2.INTER_AREA)


def _in_margin(conn: psycopg.Connection, img: np.ndarray, kind: str) -> Seen:
    card = img[MARGIN_Y:MARGIN_Y + CARD_H, MARGIN_X:MARGIN_X + CARD_W]
    view = look(conn, card)
    known = max((c["visual"] for c in view[0].values()), default=0.0) >= 0.5
    turned = view[1] is not card
    label = None
    # The label belongs above the card's own top edge. A label on the other side is a neighbour's.
    for t in ((turned,) if known else (False, True)):
        label = read_label((_turn(img) if t else img)[:MARGIN_Y])
        if label:
            turned = t
            break
    return Seen(settle(conn, view, label_text(label)), label, label is not None or kind == "cased", turned)


def _in_case(conn: psycopg.Connection, img: np.ndarray) -> Seen:
    """Only a tall outline was seen: a graded card, or an ordinary card tilted sideways."""
    best = lambda view: max((c["visual"] for c in view[0].values()), default=0.0)  # noqa: E731
    whole = look(conn, cv2.resize(img, (CARD_W, CARD_H), interpolation=cv2.INTER_AREA))
    inside = []
    for turned, side in ((False, img), (True, _turn(img))):
        label = read_label(side[:int(CASE_LABEL * img.shape[0])])
        view = look(conn, find_card(side))
        if label:
            return Seen(settle(conn, view, label_text(label)), label, True, turned)
        inside.append(view)
    inner = max(inside, key=best)
    turned = inner is inside[1]
    if best(inner) > best(whole):
        return Seen(settle(conn, inner), None, True, turned)
    return Seen(settle(conn, whole), None, False)


def see(conn: psycopg.Connection, img: np.ndarray, kind: str = "card") -> Seen:
    if kind == "case":
        return _in_case(conn, img)
    if img.shape[:2] != (CARD_H + 2 * MARGIN_Y, CARD_W + 2 * MARGIN_X):
        return Seen(settle(conn, look(conn, img)), None, kind == "cased")
    return _in_margin(conn, img, kind)
