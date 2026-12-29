"""Identify a rectified card crop by fusing OCR text with visual similarity.

Either signal alone is weak: OCR misreads foil, and reprints share artwork. A
conditional logit weighs the evidence for every candidate against each other and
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

from .embed import MODEL, embed

ACCEPT = 0.9
CANDIDATES = 40
FEATURES = ("visual", "no_visual", "name", "name_exact", "number_exact", "number_loose", "number_conflict")
WEIGHTS_FILE = Path(__file__).with_name("weights.json")

_local = threading.local()
_CODE = re.compile(r"\b([A-Z0-9]{2,5}-[A-Z]{0,2}\d{2,3})\b")  # CT13-EN003, OP01-025
_SHORT = re.compile(r"\b(\d{1,4})\b")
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
    for text, y, _ in out.lines:
        for a, b in _FRACTION.findall(text):
            out.numbers.append((strip_zeros(a), strip_zeros(b)))
        out.codes.update(_CODE.findall(text))
        if y > 0.85:
            out.tokens.update(re.findall(r"[A-Z0-9]{3,4}", text))
            out.loose.update(strip_zeros(n) for n in _SHORT.findall(text))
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
    cols = "c.id, c.name, c.number, c.printed_total, c.set_code"

    def add(rows):
        for cid, name, number, total, set_code, visual in rows:
            c = found.setdefault(cid, {"name": name, "number": number, "total": total, "set": set_code, "visual": None})
            if visual is not None:
                c["visual"] = max(visual, c["visual"] or 0.0)

    for number, total in text.numbers:
        add(conn.execute(
            f"SELECT {cols}, NULL FROM cards c WHERE number = %s AND printed_total = %s LIMIT %s",
            (number, total, CANDIDATES)).fetchall())
    if text.codes:
        add(conn.execute(f"SELECT {cols}, NULL FROM cards c WHERE number = ANY(%s) LIMIT %s",
                         (list(text.codes), CANDIDATES)).fetchall())
    numbers = [n for n, _ in text.numbers] + list(text.loose)
    for name in text.names[:3]:
        add(conn.execute(
            f"""SELECT {cols}, NULL FROM cards c WHERE lower(c.name) %% %s
                ORDER BY (c.number = ANY(%s)) DESC, similarity(lower(c.name), %s) DESC LIMIT %s""",
            (name.lower(), numbers, name.lower(), CANDIDATES)).fetchall())
    conn.execute("SET LOCAL hnsw.ef_search = 100")
    for v in vectors:
        literal = "[" + ",".join(f"{x:.6f}" for x in v) + "]"
        add(conn.execute(
            f"""SELECT {cols}, 1 - (e.embedding <=> %s::vector) FROM card_embeddings e
                JOIN cards c ON c.id = e.card_id WHERE e.model = %s
                ORDER BY e.embedding <=> %s::vector LIMIT %s""",
            (literal, MODEL, literal, CANDIDATES)).fetchall())
    return found


def features(c: dict, text: CardText) -> list[float]:
    name = name_similarity(text.names, c["name"])
    exact = c["number"] in text.codes or (c["number"], c["total"]) in text.numbers
    alone = c["number"] in text.loose or any(n == c["number"] for n, _ in text.numbers)
    if alone and c["total"] is None and c["set"] in text.tokens:
        exact = True  # number plus set code, as printed on Magic cards
    # A complete number that reads differently is evidence against; an unread one is not.
    conflict = not exact and bool(text.codes or text.numbers)
    visual = c["visual"]
    return [0.0 if visual is None else (visual - 0.7) * 10, float(visual is None), name, float(name > 0.95),
            float(exact), float(alone and not exact), float(conflict)]


def probabilities(x: np.ndarray, weights: np.ndarray, none: float) -> np.ndarray:
    """Probability of each candidate; the remainder belongs to "none of these"."""
    u = np.append(x @ weights, none)
    u = np.exp(u - u.max())
    return (u / u.sum())[:-1]


def gather(conn: psycopg.Connection, bgr: np.ndarray) -> tuple[list[int], list[str], np.ndarray]:
    """Candidate ids, names and their feature matrix. The crop may be upside down."""
    text = read_text(bgr)
    flipped = cv2.rotate(bgr, cv2.ROTATE_180)
    if len(text.names) < 2 and not text.numbers:
        other = read_text(flipped)
        if len(other.lines) > len(text.lines):
            text = other
    found = _candidates(conn, text, [embed(bgr), embed(flipped)])
    x = np.array([features(c, text) for c in found.values()]).reshape(-1, len(FEATURES))
    return list(found), [c["name"] for c in found.values()], x


@lru_cache(maxsize=1)
def _weights() -> tuple[np.ndarray, float]:
    w = json.loads(WEIGHTS_FILE.read_text())
    return np.array([w["weights"][f] for f in FEATURES]), w["none"]


def recognize(conn: psycopg.Connection, bgr: np.ndarray) -> Match | None:
    ids, names, x = gather(conn, bgr)
    if not ids:
        return None
    p = probabilities(x, *_weights())
    best = int(np.argmax(p))
    return Match(ids[best], names[best], round(float(p[best]), 3)) if p[best] >= ACCEPT else None
