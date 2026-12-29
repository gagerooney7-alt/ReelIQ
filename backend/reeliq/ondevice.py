"""Pack the Pokemon catalog, today's prices and the recognition models for the version that runs on the phone:
python -m reeliq.ondevice   (then `npm run build:solo` in web/)

Needs the artwork index (reeliq.index) and `pip install -e .[ondevice]`. Prices are a snapshot, so the app
shows their date. With --prices, first asks for the current price of every card, which takes about ten minutes.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import psycopg
from psycopg_pool import ConnectionPool

from .config import settings
from .embed import MODEL, PATH, PROJECTION
from .market.reference import refresh
from .market.service import MAX_REFERENCE_AGE

OUT = Path(__file__).resolve().parents[2] / "web" / "solo" / "data"
SOURCE = "pokemontcg"


def update_prices() -> None:
    with ConnectionPool(settings.database_url, min_size=1, max_size=7) as pool:
        with pool.connection() as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM cards WHERE source=%s ORDER BY id", (SOURCE,))]

        def one(card_id: int) -> None:
            with pool.connection() as conn:
                refresh(conn, card_id)

        with ThreadPoolExecutor(6) as workers:
            list(workers.map(one, ids))


def catalog(conn: psycopg.Connection) -> tuple[dict, np.ndarray]:
    """Cards with known artwork come first, in the order of the index."""
    now = datetime.now(timezone.utc)
    rows = conn.execute(
        """SELECT c.id, c.name, c.set_name, c.set_code, c.printed_total, c.number, p.market, p.as_of, e.embedding::text
           FROM cards c LEFT JOIN card_embeddings e ON e.card_id = c.id AND e.model = %s
           LEFT JOIN LATERAL (SELECT market, as_of FROM reference_prices WHERE card_id = c.id AND grade = '' AND currency = 'USD'
             AND market > 0 AND as_of > %s ORDER BY (variant = 'normal') DESC, market LIMIT 1) p ON true
           WHERE c.source = %s ORDER BY e.id IS NULL, c.id""", (MODEL, now - MAX_REFERENCE_AGE, SOURCE)).fetchall()
    sets: dict[tuple, int] = {}
    cards = [[r[0], r[1], sets.setdefault((r[2], r[3], r[4]), len(sets)), r[5], round(float(r[6]), 2) if r[6] else None] for r in rows]
    vectors = np.array([np.fromstring(r[8][1:-1], sep=",", dtype=np.float32) for r in rows if r[8]])
    index = np.round(vectors * (127 / np.abs(vectors).max(axis=1, keepdims=True))).astype(np.int8)
    dates = [r[7].date() for r in rows if r[7]]
    # The date most prices carry. Some cards trade so rarely that their last published price is a little older.
    as_of = max(set(dates), key=dates.count) if dates else now.date()
    return {"as_of": as_of.isoformat(), "sets": [list(s) for s in sets], "cards": cards}, index


def shrink(path: Path) -> bytes:
    """Store a model's weights at half precision and widen them when it loads: half the download, the same answers."""
    import onnx
    from onnx import TensorProto, helper, numpy_helper

    model = onnx.load(path)
    graph, nodes = model.graph, []
    weights = {w.name: w for w in graph.initializer}
    for n in graph.node:  # these models keep their weights in Constant nodes
        value = next((a.t for a in n.attribute if a.name == "value"), None) if n.op_type == "Constant" else None
        if value is None:
            nodes.append(n)
        else:
            weights[n.output[0]] = value
    del graph.initializer[:]
    casts = []
    for name, w in weights.items():
        a = numpy_helper.to_array(w)
        if w.data_type == TensorProto.FLOAT and a.size > 256 and np.abs(a).max() < 60000:
            graph.initializer.append(numpy_helper.from_array(a.astype(np.float16), name + "_half"))
            casts.append(helper.make_node("Cast", [name + "_half"], [name], to=TensorProto.FLOAT))
        else:
            graph.initializer.append(numpy_helper.from_array(a, name))
    del graph.node[:]
    graph.node.extend(casts + nodes)
    return model.SerializeToString()


def letters(path: Path) -> list[str]:
    import onnx

    return next(p.value for p in onnx.load(path).metadata_props if p.key == "character").splitlines()


def plain(data: bytes) -> bytes:
    """As text, because some places that host pages serve no other kind of data file. Compression on the way undoes most of the extra size."""
    return base64.b64encode(data)


def main() -> None:
    import rapidocr_onnxruntime

    models = Path(rapidocr_onnxruntime.__file__).parent / "models"
    reader = models / "ch_PP-OCRv4_rec_infer.onnx"
    runtime = Path(__file__).resolve().parents[2] / "web/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"
    with psycopg.connect(settings.database_url) as conn:
        cards, index = catalog(conn)
    with np.load(PROJECTION) as f:
        projection = f["mean"].astype("<f4").tobytes() + f["matrix"].astype("<f2").tobytes()
    text = lambda v: json.dumps(v, ensure_ascii=False, separators=(",", ":")).encode()  # noqa: E731
    files = {"cards.json": text(cards), "letters.json": text(letters(reader)), "index.txt": plain(index.tobytes()), "projection.txt": plain(projection),
             "artwork.txt": plain(PATH.read_bytes()), "finder.txt": plain(shrink(models / "ch_PP-OCRv4_det_infer.onnx")),
             "reader.txt": plain(shrink(reader)),
             "runtime.wasm": runtime.read_bytes()}
    OUT.mkdir(parents=True, exist_ok=True)
    for name, data in files.items():
        (OUT / name).write_bytes(data)
    (OUT / "manifest.json").write_bytes(text({n: {"size": len(d), "hash": hashlib.sha256(d).hexdigest()[:12]} for n, d in files.items()}))
    priced = sum(c[4] is not None for c in cards["cards"])
    print(f"{len(cards['cards'])} cards, {len(index)} with artwork, {priced} priced as of {cards['as_of']}, {sum(map(len, files.values())) / 1e6:.1f} MB")


if __name__ == "__main__":
    a = argparse.ArgumentParser()
    a.add_argument("--prices", action="store_true")
    if a.parse_args().prices:
        update_prices()
    main()
