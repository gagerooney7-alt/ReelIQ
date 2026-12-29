"""Image embeddings for visual matching. The same model file also runs on-device."""
from __future__ import annotations

import threading
from pathlib import Path

import cv2
import httpx
import numpy as np

MODEL = "mobilenet_v3_small_1024"
URL = ("https://storage.googleapis.com/mediapipe-models/image_embedder/"
       "mobilenet_v3_small/float32/latest/mobilenet_v3_small.tflite")
PATH = Path(__file__).resolve().parent.parent / "models" / "mobilenet_v3_small.tflite"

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


def embed(bgr: np.ndarray) -> np.ndarray:
    """L2-normalised embedding of an upright card image."""
    it = _interpreter()
    rgb = cv2.cvtColor(cv2.resize(bgr, (224, 224), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
    it.set_tensor(it.get_input_details()[0]["index"], rgb[None].astype(np.float32) / 255.0)
    it.invoke()
    v = it.get_tensor(it.get_output_details()[0]["index"])[0].copy()
    return v / (np.linalg.norm(v) or 1.0)
