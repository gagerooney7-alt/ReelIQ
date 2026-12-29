"""Identify a rectified card crop by fusing OCR text with visual similarity.

Either signal alone is weak: OCR misreads foil, and reprints share artwork.
An answer is returned only when the best candidate is both strong and clearly
ahead of the runner-up. Otherwise the scanner keeps looking at better frames.
"""
from __future__ import annotations

import re
import threading
from dataclasses import dataclass, field
from difflib import SequenceMatcher

import cv2
import numpy as np
import psycopg

from .embed import MODEL, embed

ACCEPT_SCORE = 0.62
ACCEPT_MARGIN = 0.08
CANDIDATES = 40

_local = threading.local()
_FRACTION = re.compile(r"([A-Z]{0,4}\d{1,3}[a-z]?)\s*[/|]\s*([A-Z]{0,4}\d{2,3})")


@dataclass
class CardText:
    lines: list[tuple[str, float, float]] = field(default_factory=list)  # text, centre y (0-1), height
    numbers: list[tuple[str, str]] = field(default_factory=list)
    names: list[str] = field(default_factory=list)


@dataclass
class Match:
    card_id: int
    name: str
    score: float
    margin: float


def _ocr():
    if not hasattr(_local, "ocr"):
        from rapidocr_onnxruntime import RapidOCR

        _local.ocr = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1)
    return _local.ocr


def strip_zeros(n: str) -> str:
    return re.sub(r"^([A-Za-z]*)0+(?=\d)", r"\1", n)


def read_text(bgr: np.ndarray) -> CardText:
    result, _ = _ocr()(bgr)
    h = bgr.shape[0]
    out = CardText()
    for points, text, confidence in result or []:
        if float(confidence) < 0.5:
            continue
        ys = [p[1] for p in points]
        out.lines.append((text.strip(), sum(ys) / 4 / h, (max(ys) - min(ys)) / h))
    for text, _, _ in out.lines:
        for a, b in _FRACTION.findall(text):
            out.numbers.append((strip_zeros(a), strip_zeros(b)))
    for text, _, height in sorted(out.lines, key=lambda l: -l[2])[:6]:
        name = re.sub(r"\b(HP\s*\d+|\d+\s*HP|BASIC|STAGE\s*\d)\b", "", text, flags=re.I).strip(" .:-")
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


def _candidates(conn: psycopg.Connection, text: CardText, vectors: list[np.ndarray]) -> dict[int, dict]:
    found: dict[int, dict] = {}
    cols = "c.id, c.name, c.number, c.printed_total"

    def add(rows):
        for cid, name, number, total, visual in rows:
            c = found.setdefault(cid, {"name": name, "number": number, "total": total, "visual": None})
            if visual is not None:
                c["visual"] = max(visual, c["visual"] or 0.0)

    for number, total in text.numbers:
        add(conn.execute(
            f"SELECT {cols}, NULL FROM cards c WHERE number = %s AND printed_total = %s LIMIT %s",
            (number, total, CANDIDATES)).fetchall())
    numbers = [n for n, _ in text.numbers]
    for name in text.names[:3]:
        add(conn.execute(
            f"""SELECT {cols}, NULL FROM cards c WHERE lower(c.name) %% %s
                ORDER BY (c.number = ANY(%s)) DESC, similarity(lower(c.name), %s) DESC LIMIT %s""",
            (name.lower(), numbers, name.lower(), CANDIDATES)).fetchall())
    for v in vectors:
        literal = "[" + ",".join(f"{x:.6f}" for x in v) + "]"
        add(conn.execute(
            f"""SELECT {cols}, 1 - (e.embedding <=> %s::vector) FROM card_embeddings e
                JOIN cards c ON c.id = e.card_id WHERE e.model = %s
                ORDER BY e.embedding <=> %s::vector LIMIT %s""",
            (literal, MODEL, literal, CANDIDATES)).fetchall())
    return found


def _score(c: dict, text: CardText) -> float:
    name = name_similarity(text.names, c["name"])
    number = 0.0
    for n, t in text.numbers:
        if n == c["number"]:
            number = max(number, 1.0 if t == c["total"] else 0.4)
    # Cosine similarity between unrelated cards is already high, so rescale the useful range.
    visual = None if c["visual"] is None else float(np.clip((c["visual"] - 0.6) / 0.35, 0, 1))
    if visual is None:
        return 0.55 * name + 0.45 * number
    return 0.30 * name + 0.30 * number + 0.40 * visual


def recognize(conn: psycopg.Connection, bgr: np.ndarray) -> Match | None:
    """`bgr` is a perspective-corrected portrait crop that may be upside down."""
    text = read_text(bgr)
    flipped = cv2.rotate(bgr, cv2.ROTATE_180)
    if len(text.names) < 2 and not text.numbers:
        other = read_text(flipped)
        if len(other.lines) > len(text.lines):
            text = other
    ranked = sorted(
        ((_score(c, text), cid, c) for cid, c in
         _candidates(conn, text, [embed(bgr), embed(flipped)]).items()),
        key=lambda r: -r[0],
    )
    if not ranked:
        return None
    score, cid, card = ranked[0]
    margin = score - (ranked[1][0] if len(ranked) > 1 else 0.0)
    if score < ACCEPT_SCORE or margin < ACCEPT_MARGIN:
        return None
    return Match(cid, card["name"], round(score, 3), round(margin, 3))
