"""Identify a rectified card crop by fusing OCR text with visual similarity.

Stage 1 compares artwork only (about 10 ms) and settles most cards. Stage 2 also
reads the text (a few hundred ms) for reprints that share artwork and unclear views.

At each stage a conditional logit weighs the candidates against each other and
against "none of these", so the result is a probability. Weights are fitted by
`python -m reeliq.evaluate --fit`. Below ACCEPT the scanner keeps looking.
"""
from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np
import psycopg

from .embed import MODEL, embed, to_sql

ACCEPT = 0.9
CANDIDATES = 40
FEATURES = ("visual", "lead", "no_visual", "name", "name_exact", "number_exact", "number_loose", "number_conflict",
            "name_and_number")
WEIGHTS_FILE = Path(__file__).with_name("weights.json")

_local = threading.local()
_CODE = re.compile(r"\b([A-Z0-9]{2,5}-[A-Z]{0,2}\d{2,3})\b")  # CT13-EN003, OP01-025
_SHORT = re.compile(r"(?<![\d/])(\d{1,4})(?![\d/])")  # also "R0314": rarity and number read as one word
_SET = re.compile(r"\b([A-Z0-9]{3,4})(?:\W*EN)?\b")     # also "BLCEN": set and language read as one word
_FRACTION = re.compile(r"([A-Z]{0,4}\d{1,3}[a-z]?)\s*[/|]\s*([A-Z]{0,4}\d{2,3})")


@dataclass
class CardText:
    lines: list[tuple[str, float, float]] = field(default_factory=list)  # text, centre y (0-1), height
    numbers: list[tuple[str, str]] = field(default_factory=list)
    names: list[str] = field(default_factory=list)
    codes: set[str] = field(default_factory=set)   # complete printed codes
    tokens: set[str] = field(default_factory=set)  # short capitals, possible set codes
    loose: set[str] = field(default_factory=set)   # bare numbers near the bottom edge


@dataclass
class Match:
    card_id: int
    name: str
    probability: float


def _ocr(small: bool = False):
    """`small` looks for text at reduced size, three times faster. Enough for the large print on a label."""
    name = "ocr_small" if small else "ocr"
    if not hasattr(_local, name):
        from rapidocr_onnxruntime import RapidOCR

        setattr(_local, name, RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1, det_limit_side_len=480,
                                       det_limit_type="max" if small else "min"))
    return getattr(_local, name)


def strip_zeros(n: str) -> str:
    return re.sub(r"^([A-Za-z]*)0+(?=\d)", r"\1", n)


def ocr_lines(bgr: np.ndarray, label: bool = False) -> list[tuple[str, float, float]]:
    """Text, centre height and size of each line. On a label, upside-down lines are left out: they are a neighbour's."""
    result, _ = _ocr(small=True)(bgr, use_cls=False) if label else _ocr()(bgr)
    h, out = bgr.shape[0], []
    for points, text, confidence in result or []:
        if float(confidence) < 0.5:
            continue
        ys = [p[1] for p in points]
        out.append((text.strip(), sum(ys) / 4 / h, (max(ys) - min(ys)) / h))
    return out


def read_text(bgr: np.ndarray, upright: bool = True) -> CardText:
    """Set codes and bare numbers count only at the bottom edge, or at both if the crop may be upside down."""
    out = CardText(ocr_lines(bgr))
    for text, y, _ in out.lines:
        for a, b in _FRACTION.findall(text):
            out.numbers.append((strip_zeros(a), strip_zeros(b)))
        out.codes.update(_CODE.findall(text))
        if y > 0.85 or (not upright and y < 0.15):
            out.tokens.update(_SET.findall(text))
            out.loose.update(strip_zeros(n) for n in _SHORT.findall(text))
    for text, _, height in sorted(out.lines, key=lambda l: -l[2])[:6]:
        name = re.sub(r"\b(HP\s*\d+|\d+\s*HP|BASIC|STAGE\s*\d)\b|[LlwW][Vv]?\.\s*\d+$", "", text, flags=re.I).strip(" .:-")
        if len(re.sub(r"[^A-Za-z]", "", name)) >= 3:
            out.names.append(name)
    return out


def _plain(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def name_similarity(read: list[str], name: str) -> float:
    target = _plain(name)
    if not target:
        return 0.0
    return max((SequenceMatcher(None, _plain(r), target).ratio() for r in read), default=0.0)


_COLS = "c.id, c.name, c.number, c.printed_total, c.set_code"


def _entry(row) -> dict:
    return {"name": row[1], "number": row[2], "total": row[3], "set": row[4], "visual": row[5]}


def by_artwork(conn: psycopg.Connection, v: np.ndarray) -> dict[int, dict]:
    literal = to_sql(v)
    conn.execute("SET LOCAL hnsw.ef_search = 100")
    rows = conn.execute(
        f"""SELECT {_COLS}, 1 - (e.embedding <=> %s::vector) FROM card_embeddings e
            JOIN cards c ON c.id = e.card_id WHERE e.model = %s
            ORDER BY e.embedding <=> %s::vector LIMIT %s""",
        (literal, MODEL, literal, CANDIDATES)).fetchall()
    return {r[0]: _entry(r) for r in rows}


def by_text(conn: psycopg.Connection, text: CardText, v: np.ndarray) -> dict[int, dict]:
    """Cards matching the printed text, with their artwork similarity where indexed."""
    ids: set[int] = set()
    for number, total in text.numbers:
        ids.update(r[0] for r in conn.execute(
            "SELECT id FROM cards WHERE number = %s AND printed_total = %s LIMIT %s", (number, total, CANDIDATES)))
    if text.codes:
        ids.update(r[0] for r in conn.execute(
            "SELECT id FROM cards WHERE number = ANY(%s) LIMIT %s", (list(text.codes), CANDIDATES)))
    numbers = [n for n, _ in text.numbers] + list(text.loose)
    for name in text.names[:3]:
        ids.update(r[0] for r in conn.execute(
            """SELECT id FROM cards WHERE lower(name) %% %s
               ORDER BY (number = ANY(%s)) DESC, similarity(lower(name), %s) DESC LIMIT %s""",
            (name.lower(), numbers, name.lower(), CANDIDATES)))
    rows = conn.execute(
        f"""SELECT {_COLS}, 1 - (e.embedding <=> %s::vector) FROM cards c
            LEFT JOIN card_embeddings e ON e.card_id = c.id AND e.model = %s WHERE c.id = ANY(%s)""",
        (to_sql(v), MODEL, list(ids))).fetchall()
    return {r[0]: _entry(r) for r in rows}


def features(c: dict, text: CardText) -> list[float]:
    name = name_similarity(text.names, c["name"])
    exact = c["number"] in text.codes or (c["number"], c["total"]) in text.numbers
    alone = c["number"] in text.loose or any(n == c["number"] for n, _ in text.numbers)
    if alone and c["total"] is None and c["set"] in text.tokens:
        exact = True  # number plus set code, as printed on Magic cards
    # A complete number that reads differently is evidence against; an unread one is not.
    conflict = not exact and bool(text.codes or text.numbers)
    visual = c["visual"]
    return [0.0 if visual is None else (visual - 0.3) * 10, 0.0, float(visual is None), name, float(name > 0.95),
            float(exact), float(alone and not exact), float(conflict),
            float(exact and name > 0.8)]  # agreeing name and printed identifier: one specific printing


def with_lead(x: np.ndarray) -> np.ndarray:
    """Fill in how far the best artwork match is ahead of the next one."""
    x = x.copy()
    x[:, 1] = 0.0
    seen = np.flatnonzero(x[:, 2] == 0)
    if len(seen):
        order = seen[np.argsort(-x[seen, 0])]
        runner_up = x[order[1], 0] if len(order) > 1 else 0.0
        x[order[0], 1] = min(x[order[0], 0] - runner_up, 2.5)
    return x


def probabilities(x: np.ndarray, weights: np.ndarray, none: float) -> np.ndarray:
    """Probability of each candidate; the remainder belongs to "none of these"."""
    u = np.append(with_lead(x) @ weights, none)
    u = np.exp(u - u.max())
    return (u / u.sum())[:-1]


def look(conn: psycopg.Connection, bgr: np.ndarray) -> tuple[dict[int, dict], np.ndarray, np.ndarray]:
    """Artwork candidates, plus the crop and its embedding turned the right way up."""
    turned = cv2.rotate(bgr, cv2.ROTATE_180)
    options = [(by_artwork(conn, v), img, v) for img, v in ((bgr, embed(bgr)), (turned, embed(turned)))]
    return max(options, key=lambda o: max((c["visual"] for c in o[0].values()), default=0.0))


def read(conn: psycopg.Connection, found: dict[int, dict], img: np.ndarray, v: np.ndarray) -> tuple[dict[int, dict], CardText]:
    """Add text evidence. If the best orientation reads as nothing, try the other one."""
    upright = max((c["visual"] for c in found.values()), default=0.0) >= 0.5
    text = read_text(img, upright)
    if len(text.names) < 2 and not text.numbers and not text.codes:
        other = read_text(cv2.rotate(img, cv2.ROTATE_180), upright)
        if len(other.lines) > len(text.lines):
            text = other
    return found | by_text(conn, text, v), text


def matrix(found: dict[int, dict], text: CardText) -> np.ndarray:
    return np.array([features(c, text) for c in found.values()]).reshape(-1, len(FEATURES))


@lru_cache(maxsize=1)
def load_weights() -> dict[str, tuple[np.ndarray, float]]:
    stored = json.loads(WEIGHTS_FILE.read_text())
    return {k: (np.array([w["weights"][f] for f in FEATURES]), w["none"]) for k, w in stored.items()}


def _best(found: dict[int, dict], text: CardText, stage: str) -> Match | None:
    if not found:
        return None
    p = probabilities(matrix(found, text), *load_weights()[stage])
    i = int(np.argmax(p))
    if p[i] < ACCEPT:
        return None
    card_id = list(found)[i]
    return Match(card_id, found[card_id]["name"], round(float(p[i]), 3))


def settle(conn: psycopg.Connection, view: tuple[dict[int, dict], np.ndarray, np.ndarray],
           extra: CardText | None = None) -> Match | None:
    """Decide which card a view shows. `extra` is text from outside the card, such as a grading label."""
    found, img, v = view
    match = _best(found, CardText(), "artwork")
    if match:
        return match
    found, text = read(conn, found, img, v)
    if extra and extra.names:
        text.names += extra.names
        text.loose |= extra.loose
        found = found | by_text(conn, CardText(names=extra.names, loose=extra.loose), v)
    return _best(found, text, "full")


def recognize(conn: psycopg.Connection, bgr: np.ndarray) -> Match | None:
    """`bgr` is a perspective-corrected portrait crop that may be upside down."""
    return settle(conn, look(conn, bgr))
