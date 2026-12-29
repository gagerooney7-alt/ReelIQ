"""Recognition accuracy on degraded catalog scans:  python -m reeliq.evaluate [--n 60] [--fit]

Uses the high-resolution scan of each card (the index holds the small one) and
applies camera-like damage: tilt error, uneven light, glare, blur, low resolution
and JPEG noise. These are not photographs, so treat results as an upper bound.

Every query is also scored with the right card removed, which measures how often
a card that is missing from the catalog would be given a wrong name. With --fit,
weights are fitted on half the cards and all reported numbers come from the other half.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

import cv2
import httpx
import numpy as np
import psycopg
from scipy.optimize import minimize

from .config import settings
from .recognize import ACCEPT, FEATURES, WEIGHTS_FILE, _weights, gather, probabilities


def degrade(img: np.ndarray, height: int, rng: np.random.Generator) -> np.ndarray:
    h, w = img.shape[:2]
    corners = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    moved = corners + rng.normal(0, 0.012 * w, (4, 2)).astype(np.float32)
    out = cv2.warpPerspective(img, cv2.getPerspectiveTransform(moved, corners), (w, h), borderValue=(70, 80, 95))
    out = cv2.resize(out, (int(height * 63 / 88), height), interpolation=cv2.INTER_AREA).astype(np.float32)
    h, w = out.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    angle = rng.uniform(0, 2 * np.pi)
    ramp = (xx / w - 0.5) * np.cos(angle) + (yy / h - 0.5) * np.sin(angle)
    out *= (rng.uniform(0.7, 1.1) + 0.35 * ramp)[..., None]
    gx, gy, r = rng.uniform(0.1, 0.9) * w, rng.uniform(0.15, 0.85) * h, rng.uniform(0.08, 0.2) * h
    out += (110 * np.exp(-((xx - gx) ** 2 + (yy - gy) ** 2) / (2 * r * r)))[..., None]
    out *= rng.uniform(0.94, 1.06, 3).astype(np.float32)
    out = cv2.GaussianBlur(out, (0, 0), rng.uniform(0.4, 0.9)) + rng.normal(0, 5, out.shape)
    out = np.clip(out, 0, 255).astype(np.uint8)
    out = cv2.imdecode(cv2.imencode(".jpg", out, [cv2.IMWRITE_JPEG_QUALITY, 80])[1], 1)
    out = cv2.resize(out, (480, 670), interpolation=cv2.INTER_LINEAR)
    return cv2.rotate(out, cv2.ROTATE_180) if rng.random() < 0.3 else out


def scan(row, cache: Path | None) -> np.ndarray | None:
    path = cache / f"{row[0]}.png" if cache else None
    if path and path.exists():
        return cv2.imread(str(path))
    r = httpx.get(row[4].replace(".png", "_hires.png"), timeout=30,
                  headers={"User-Agent": "card-catalog-importer/1.0"})
    if r.status_code != 200:
        return None
    if path:
        path.write_bytes(r.content)
    return cv2.imdecode(np.frombuffer(r.content, np.uint8), cv2.IMREAD_COLOR)


def collect(n: int, heights: list[int], cache: Path | None) -> list[dict]:
    with psycopg.connect(settings.database_url) as conn:
        rows = conn.execute(
            """SELECT c.id, c.name, c.set_name, c.number, c.image_url FROM cards c
               JOIN card_embeddings e ON e.card_id = c.id WHERE c.source = 'pokemontcg'
               ORDER BY md5(c.id::text || 'eval') LIMIT %s""", (n,)).fetchall()

    def one(job):
        i, row = job
        img = scan(row, cache)
        out = []
        for h in heights if img is not None else []:
            with psycopg.connect(settings.database_url) as conn:
                ids, names, x = gather(conn, degrade(img, h, np.random.default_rng(row[0] + h)))
            out.append({"card": i, "height": h, "truth": row[0], "ids": np.array(ids), "names": names, "x": x,
                        "label": f"{row[1]} ({row[2]} {row[3]})"})
        return out

    with ThreadPoolExecutor(4) as pool:
        return [q for qs in pool.map(one, enumerate(rows)) for q in qs]


def fit(queries: list[dict]) -> tuple[np.ndarray, float]:
    rng = np.random.default_rng(0)
    examples = []  # (features, index of the right row, or None for "none of these")
    for q in queries:
        x, hit = q["x"], np.flatnonzero(q["ids"] == q["truth"])
        blind = x.copy()  # catalogs without an image index must work on text alone
        blind[:, 0], blind[:, 1] = 0.0, 1.0
        for m in (x, blind) if rng.random() < 0.4 else (x,):
            examples.append((m, int(hit[0]) if len(hit) else None))
            if len(hit):
                examples.append((np.delete(m, hit, axis=0), None))

    def loss(theta):
        total = 0.0
        for x, y in examples:
            u = np.append(x @ theta[:-1], theta[-1])
            total += np.logaddexp.reduce(u) - u[-1 if y is None else y]
        return total + 0.02 * float(theta[:-1] @ theta[:-1])

    r = minimize(loss, np.zeros(len(FEATURES) + 1), method="L-BFGS-B")
    return r.x[:-1], float(r.x[-1])


def report(queries: list[dict], weights: np.ndarray, none: float) -> None:
    def answer(ids, x):
        if not len(ids):
            return None
        p = probabilities(x, weights, none)
        return int(np.argmax(p)) if p.max() >= ACCEPT else None

    for h in sorted({q["height"] for q in queries}, reverse=True):
        part = [q for q in queries if q["height"] == h]
        right = wrong = named_missing = 0
        for q in part:
            a = answer(q["ids"], q["x"])
            if a is not None:
                ok = q["ids"][a] == q["truth"]
                right, wrong = right + ok, wrong + (not ok)
                if not ok:
                    print(f"  wrong @{h}: {q['label']} -> {q['names'][a]} #{q['ids'][a]}")
            keep = q["ids"] != q["truth"]
            named_missing += answer(q["ids"][keep], q["x"][keep]) is not None
        n = len(part)
        print(f"{h}px: right {right}/{n}, wrong {wrong}/{n}, unsure {n - right - wrong}/{n}; "
              f"named when missing from catalog {named_missing}/{n}")


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--n", type=int, default=60)
    a.add_argument("--heights", type=int, nargs="*", default=[600, 420, 300])
    a.add_argument("--cache", type=Path)
    a.add_argument("--fit", action="store_true")
    args = a.parse_args()
    data = collect(args.n, args.heights, args.cache)
    if args.fit:
        weights, none = fit([q for q in data if q["card"] % 2 == 0])
        WEIGHTS_FILE.write_text(json.dumps(
            {"weights": dict(zip(FEATURES, map(float, weights))), "none": none}, indent=2) + "\n")
        print({k: round(float(v), 2) for k, v in zip(FEATURES, weights)}, "none", round(none, 2))
        data = [q for q in data if q["card"] % 2]
    else:
        weights, none = _weights()
    report(data, weights, none)
