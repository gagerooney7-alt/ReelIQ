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
from .recognize import (
    ACCEPT, FEATURES, WEIGHTS_FILE, CardText, load_weights, look, matrix, probabilities, read, with_lead,
)

ARTWORK_ONLY = [FEATURES.index("visual"), FEATURES.index("lead")]


def degrade(img: np.ndarray, height: int, rng: np.random.Generator, flip: bool = True) -> np.ndarray:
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
    return cv2.rotate(out, cv2.ROTATE_180) if flip and rng.random() < 0.3 else out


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
                art, upright, v = look(conn, degrade(img, h, np.random.default_rng(row[0] + h)))
                full, text = read(conn, art, upright, v)
            out.append({"card": i, "height": h, "truth": row[0], "label": f"{row[1]} ({row[2]} {row[3]})",
                        "names": {k: c["name"] for k, c in full.items()},
                        "artwork": (np.array(list(art)), matrix(art, CardText())),
                        "full": (np.array(list(full)), matrix(full, text))})
        return out

    with ThreadPoolExecutor(4) as pool:
        return [q for qs in pool.map(one, enumerate(rows)) for q in qs]


def fit(queries: list[dict], stage: str) -> tuple[np.ndarray, float]:
    rng = np.random.default_rng(0)
    use = ARTWORK_ONLY if stage == "artwork" else list(range(len(FEATURES)))
    examples = []  # (features, index of the right row, or None for "none of these")
    for q in queries:
        ids, x = q[stage]
        hit = np.flatnonzero(ids == q["truth"])
        blind = x.copy()  # catalogs without an artwork index must work on text alone
        blind[:, 0], blind[:, 2] = 0.0, 1.0
        for m in (x, blind) if stage == "full" and rng.random() < 0.4 else (x,):
            examples.append((with_lead(m)[:, use], int(hit[0]) if len(hit) else None))
            if len(hit):
                examples.append((with_lead(np.delete(m, hit, axis=0))[:, use], None))

    def loss(theta):
        total = 0.0
        for x, y in examples:
            u = np.append(x @ theta[:-1], theta[-1])
            total += np.logaddexp.reduce(u) - u[-1 if y is None else y]
        return total + 0.02 * float(theta[:-1] @ theta[:-1])

    r = minimize(loss, np.zeros(len(use) + 1), method="L-BFGS-B")
    weights = np.zeros(len(FEATURES))
    weights[use] = r.x[:-1]
    return weights, float(r.x[-1])


def report(queries: list[dict], models: dict[str, tuple[np.ndarray, float]]) -> None:
    def answer(q, without_truth=False):
        for stage in ("artwork", "full"):
            ids, x = q[stage]
            if without_truth:
                keep = ids != q["truth"]
                ids, x = ids[keep], x[keep]
            if len(ids):
                p = probabilities(x, *models[stage])
                if p.max() >= ACCEPT:
                    return int(ids[np.argmax(p)]), stage
        return None, None

    for h in sorted({q["height"] for q in queries}, reverse=True):
        part = [q for q in queries if q["height"] == h]
        right = wrong = fast = missing = other_name = 0
        for q in part:
            got, stage = answer(q)
            if got is not None:
                fast += stage == "artwork"
                right, wrong = right + (got == q["truth"]), wrong + (got != q["truth"])
                if got != q["truth"]:
                    print(f"  wrong @{h} ({stage}): {q['label']} -> {q['names'][got]} #{got}")
            got, _ = answer(q, without_truth=True)
            if got is not None:
                missing += 1
                other_name += q["names"][got] not in q["label"]
        n = len(part)
        print(f"{h}px: right {right}/{n}, wrong {wrong}/{n}, unsure {n - right - wrong}/{n}; settled by artwork "
              f"{fast}/{n}; answered though missing from catalog {missing}/{n} ({other_name} with another name)")


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--n", type=int, default=60)
    a.add_argument("--heights", type=int, nargs="*", default=[600, 420, 300])
    a.add_argument("--cache", type=Path)
    a.add_argument("--fit", action="store_true")
    args = a.parse_args()
    data = collect(args.n, args.heights, args.cache)
    models = load_weights() if not args.fit else {}
    if args.fit:
        for stage in ("artwork", "full"):
            models[stage] = fit([q for q in data if q["card"] % 2 == 0], stage)
            print(stage, {k: round(float(v), 2) for k, v in zip(FEATURES, models[stage][0])}, "none", round(models[stage][1], 2))
        WEIGHTS_FILE.write_text(json.dumps(
            {k: {"weights": dict(zip(FEATURES, map(float, w))), "none": n} for k, (w, n) in models.items()}, indent=2) + "\n")
        data = [q for q in data if q["card"] % 2]
    report(data, models)
