"""Image embeddings for visual matching: a stock mobile model plus a learned projection."""
from __future__ import annotations

import threading
from functools import lru_cache
from pathlib import Path

import cv2
import httpx
import numpy as np

MODEL = "mobilenet_v3_small_1024"
URL = ("https://storage.googleapis.com/mediapipe-models/image_embedder/"
       "mobilenet_v3_small/float32/latest/mobilenet_v3_small.tflite")
PATH = Path(__file__).resolve().parent.parent / "models" / "mobilenet_v3_small.tflite"
PROJECTION = Path(__file__).with_name("projection.npz")  # learned by reeliq.adapt
DIMS = 512

_local = threading.local()
_download = threading.Lock()


def _interpreter():
    if not hasattr(_local, "interpreter"):
        from ai_edge_litert.interpreter import Interpreter

        with _download:
            if not PATH.exists():
                PATH.parent.mkdir(parents=True, exist_ok=True)
                r = httpx.get(URL, timeout=60, follow_redirects=True)
                r.raise_for_status()
                PATH.write_bytes(r.content)
        interpreter = Interpreter(str(PATH), num_threads=1)
        interpreter.allocate_tensors()
        _local.interpreter = interpreter
    return _local.interpreter


def embed_raw(bgr: np.ndarray) -> np.ndarray:
    """L2-normalised stock embedding (1024) of an upright card image."""
    it = _interpreter()
    rgb = cv2.cvtColor(cv2.resize(bgr, (224, 224), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
    it.set_tensor(it.get_input_details()[0]["index"], rgb[None].astype(np.float32) / 255.0)
    it.invoke()
    v = it.get_tensor(it.get_output_details()[0]["index"])[0].copy()
    return v / (np.linalg.norm(v) or 1.0)


@lru_cache(maxsize=1)
def load_projection() -> tuple[np.ndarray, np.ndarray]:
    with np.load(PROJECTION) as f:
        return f["mean"], f["matrix"].astype(np.float32)


def project(raw: np.ndarray) -> np.ndarray:
    """Map stock embeddings into the camera-robust space used for matching."""
    mean, matrix = load_projection()
    v = (raw - mean) @ matrix
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-9)


def embed(bgr: np.ndarray) -> np.ndarray:
    return project(embed_raw(bgr))


def to_sql(v: np.ndarray) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in v) + "]"
