#!/usr/bin/env python3
"""
Fast single-line and batch Kraken 7.3 HTR recognizer for NSDAP card strips.

Loads the recognition model ONCE into memory and runs direct single-line CTC
inference (`rpred`) on preprocessed card strips, returning NFC-normalized text
and calibrated per-character CTC confidence (0-100).

Running one process per batch eliminates the ~2.5s PyTorch/Kraken cold-start
overhead per image and avoids layout-segmentation dropouts on faint cursive.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
import tempfile
import time
import unicodedata
from pathlib import Path

from PIL import Image
from kraken import rpred
from kraken.containers import BBoxLine, BaselineLine, Segmentation
from kraken.lib import models
from kraken.models import load_models

SCRIPT_DIR = Path(__file__).resolve().parent
PREPROCESS_PATH = SCRIPT_DIR / "htr-preprocess.py"


def _load_preprocessor():
    if not PREPROCESS_PATH.exists():
        return None
    spec = importlib.util.spec_from_file_location("htr_preprocess", str(PREPROCESS_PATH))
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


FORM_LABEL_PREFIX = re.compile(r"^(?:(?:na|a)?me|[a-zäöü]{1,2})\s*[:;,]+\s*", re.IGNORECASE)
INLINE_VORNAME = re.compile(r"\b(?:vorname|first\s+name)\s*[:.;,]?\s*", re.IGNORECASE)
TRAILING_COLUMN = re.compile(r"\s+(?:wohn(?:ung|un|u)?|ortsgr\.?|wo)\s*[:.;,]*$", re.IGNORECASE)


def clean_name_reading(raw: str) -> str:
    """Strip printed NSDAP form furniture while preserving the person's exact name."""
    text = unicodedata.normalize("NFC", raw or "").strip()
    text = re.sub(r"\s+", " ", text)
    text = FORM_LABEL_PREFIX.sub("", text)
    text = INLINE_VORNAME.sub(" ", text)
    text = TRAILING_COLUMN.sub("", text)
    text = re.sub(r"\s+", " ", text).strip(" .,:;-")
    return text


def recognize_one(net, image_path: str, prep_mod, preprocess: bool, target_height: int, clean_name: bool) -> dict:
    t0 = time.perf_counter()
    src = Path(image_path)
    if not src.exists():
        return {"ok": False, "path": image_path, "reason": "file not found", "text": "", "raw_text": "", "confidence": 0}

    use_path = str(src)
    tmp_file = None
    try:
        if preprocess and prep_mod is not None:
            fd, tmp_name = tempfile.mkstemp(prefix="nsdap-htr-", suffix=".png")
            os.close(fd)
            tmp_file = tmp_name
            res = prep_mod.preprocess_crop(str(src), tmp_file, target_height=target_height)
            if not res.get("ok"):
                return {
                    "ok": False,
                    "path": image_path,
                    "reason": res.get("reason", "preprocess_rejected"),
                    "text": "",
                    "raw_text": "",
                    "confidence": 0,
                    "ms": round((time.perf_counter() - t0) * 1000, 1),
                }
            use_path = tmp_file

        with Image.open(use_path) as im_raw:
            im = im_raw.convert("L")
            w, h = im.size

        seg_type = getattr(net, "seg_type", "bbox")
        if seg_type == "baselines":
            by = int(h * 0.72)
            seg = Segmentation(
                type="baselines",
                imagename=use_path,
                text_direction="horizontal-lr",
                script_detection=False,
                lines=[
                    BaselineLine(
                        id="l0",
                        baseline=[(0, by), (max(1, w - 1), by)],
                        boundary=[(0, 0), (max(1, w - 1), 0), (max(1, w - 1), max(1, h - 1)), (0, max(1, h - 1))],
                    )
                ],
            )
        else:
            seg = Segmentation(
                type="bbox",
                imagename=use_path,
                text_direction="horizontal-lr",
                script_detection=False,
                lines=[BBoxLine(id="l0", bbox=(0, 0, w, h))],
            )

        recs = list(rpred.rpred(net, im, seg))
        if not recs:
            return {
                "ok": True,
                "path": image_path,
                "text": "",
                "raw_text": "",
                "confidence": 0,
                "ms": round((time.perf_counter() - t0) * 1000, 1),
            }

        raw_text = unicodedata.normalize("NFC", recs[0].prediction).strip()
        confs = recs[0].confidences
        confidence = int(round((sum(confs) / len(confs)) * 100.0)) if confs else 0
        text = clean_name_reading(raw_text) if clean_name else raw_text

        return {
            "ok": True,
            "path": image_path,
            "text": text,
            "raw_text": raw_text,
            "confidence": max(0, min(100, confidence)),
            "ms": round((time.perf_counter() - t0) * 1000, 1),
        }
    finally:
        if tmp_file:
            try:
                os.unlink(tmp_file)
            except OSError:
                pass


def load_recognizer(model_path: str):
    """Load either CoreML (.mlmodel) or Kraken 7 (.safetensors) recognition weights."""
    try:
        return models.load_any(model_path, device="cpu")
    except Exception:
        loaded = load_models(model_path)
        if not loaded:
            raise RuntimeError(f"No models found inside {model_path}")
        nn = loaded[0]
        nn.eval()
        return models.TorchSeqRecognizer(nn, device="cpu")


def main(argv: list[str]) -> int:
    model_path = None
    batch_path = None
    single_path = None
    preprocess = True
    clean_name = True
    target_height = 120

    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg == "--model" and i + 1 < len(argv):
            model_path = argv[i + 1]
            i += 2
        elif arg == "--batch" and i + 1 < len(argv):
            batch_path = argv[i + 1]
            i += 2
        elif arg == "--height" and i + 1 < len(argv):
            target_height = int(argv[i + 1])
            i += 2
        elif arg == "--no-preprocess":
            preprocess = False
            i += 1
        elif arg == "--raw-text":
            clean_name = False
            i += 1
        else:
            single_path = arg
            i += 1

    if not model_path or (not batch_path and not single_path):
        print(
            "Usage: htr-read.py --model <path> [--no-preprocess] [--raw-text] (<image.png> | --batch <jobs.jsonl>)",
            file=sys.stderr,
        )
        return 2

    t_load = time.perf_counter()
    net = load_recognizer(model_path)
    load_ms = round((time.perf_counter() - t_load) * 1000, 1)
    prep_mod = _load_preprocessor() if preprocess else None

    if batch_path:
        results = []
        for raw_line in Path(batch_path).read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            job = json.loads(line)
            img = job["path"] if isinstance(job, dict) else str(job)
            field = job.get("field", "name") if isinstance(job, dict) else "name"
            res = recognize_one(net, img, prep_mod, preprocess, target_height, clean_name and field == "name")
            if isinstance(job, dict) and "id" in job:
                res["id"] = job["id"]
            results.append(res)
        print(json.dumps({"model": Path(model_path).name, "load_ms": load_ms, "results": results}, ensure_ascii=False))
        return 0

    res = recognize_one(net, single_path, prep_mod, preprocess, target_height, clean_name)
    res["model"] = Path(model_path).name
    res["load_ms"] = load_ms
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
