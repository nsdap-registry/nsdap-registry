#!/usr/bin/env python3
"""
Deterministic line-crop preprocessor for NSDAP microfilm card strips.

Raw 600 DPI crops from `readFieldStrip` routinely contain five distractors
that confuse single-line HTR models (Kraken / CRNN / TrOCR):
  1. Degenerate narrow slivers (e.g. 70x400px showing only `e:` of `Name:`)
  2. Vertical double-rules + adjacent column labels (`Wohnung:`, `Ortsgr:`)
  3. Thick black horizontal card-divider bars along the top or bottom edge
  4. Adjacent printed/handwritten lines (`Hinweis.` above, `Beruf:/Geborene:`
     or birth dates below)
  5. Left-edge printed label tails (`me:`, `e:`) and low-contrast grey ink

This script cleans a single PNG (or a JSONL batch) into a tight, high-contrast
single-line image suitable for both `ketos train` and `kraken ocr`.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image


MIN_CROP_WIDTH = 150
MIN_ASPECT_RATIO = 1.3


def is_sliver(width: int, height: int) -> bool:
    return width < MIN_CROP_WIDTH or height <= 0 or (width / height) < MIN_ASPECT_RATIO


def _remove_right_column_rule(arr: np.ndarray, bg: float) -> np.ndarray:
    """Cut off the vertical double-rule and right-hand card column (Wohnung/Ortsgr)."""
    h, w = arr.shape
    start_x = int(w * 0.48)
    if start_x >= w - 10:
        return arr

    # Detect both black and faint grey vertical ruling bars spanning >=50% of crop height.
    thresh = min(185.0, bg - 26.0)
    dark_frac = (arr[:, start_x:] < thresh).mean(axis=0)
    hits = np.where(dark_frac >= 0.50)[0]
    if len(hits) > 0:
        cut_x = start_x + int(hits[0]) - 8
        if cut_x >= int(w * 0.35):
            return arr[:, :cut_x]

    return arr


def _mask_horizontal_bars(arr: np.ndarray, bg: float) -> np.ndarray:
    """Whiten thick horizontal card-divider rules near the very top or bottom edge."""
    out = arr.copy()
    h, w = out.shape
    dark = out < min(125.0, bg - 65.0)

    # Only scan the outer margins (top 18% and bottom 24%) so we never cut
    # through the writing baseline inside the primary text band.
    bands = list(range(0, int(h * 0.18))) + list(range(int(h * 0.76), h))
    bar_rows = np.zeros(h, dtype=bool)
    for y in bands:
        if dark[y].mean() >= 0.55:
            bar_rows[y] = True

    if not bar_rows.any():
        return out

    ys = np.where(bar_rows)[0]
    for y in ys:
        y0 = max(0, y - 4)
        y1 = min(h, y + 5)
        region = out[y0:y1, :]
        region[region < bg - 20.0] = bg

    return out


def _isolate_primary_band(arr: np.ndarray, bg: float) -> tuple[np.ndarray, int, int]:
    """Keep the primary horizontal text line and drop neighboring-line bleed-through."""
    h, w = arr.shape
    thresh = max(35.0, bg - 38.0)
    fg = arr < thresh

    # Ignore dotted baseline rows (sparse dots spaced along a single thin strip)
    # when scoring text mass, while still allowing them inside the chosen band.
    row_counts = fg.sum(axis=1).astype(np.float32)

    # Light vertical smoothing bridges small gaps inside broken typewriter letters
    # without bridging the whitespace gap between separate card lines.
    kernel = np.ones(3, dtype=np.float32) / 3.0
    smooth = np.convolve(row_counts, kernel, mode="same")

    min_row_px = max(14.0, w * 0.015)
    active = smooth >= min_row_px

    # Extract contiguous vertical bands.
    bands: list[tuple[int, int, float]] = []
    in_band = False
    start = 0
    for y in range(h):
        if active[y] and not in_band:
            in_band = True
            start = y
        elif not active[y] and in_band:
            in_band = False
            if y - start >= 12:
                mass = float(row_counts[start:y].sum())
                bands.append((start, y, mass))
    if in_band and h - start >= 12:
        mass = float(row_counts[start:h].sum())
        bands.append((start, h, mass))

    if not bands:
        return arr, 0, h

    # Only merge tiny gaps (umlaut / i-dots), never distinct stacked card lines.
    gap_merge = max(6, int(h * 0.014))
    merged: list[tuple[int, int, float]] = [bands[0]]
    for b_start, b_end, b_mass in bands[1:]:
        p_start, p_end, p_mass = merged[-1]
        if b_start - p_end <= gap_merge:
            merged[-1] = (p_start, b_end, p_mass + b_mass)
        else:
            merged.append((b_start, b_end, b_mass))

    if len(merged) == 1:
        b_start, b_end, _ = merged[0]
        pad = max(14, int((b_end - b_start) * 0.2))
        y0 = max(0, b_start - pad)
        y1 = min(h, b_end + pad)
        return arr[y0:y1, :], y0, y1

    # Pick the primary line closest to the label anchor row (~44% of crop height),
    # weighted by ink mass so stray specks cannot beat the real name line.
    best_idx = 0
    best_score = -1.0
    for idx, (b_start, b_end, b_mass) in enumerate(merged):
        center_frac = ((b_start + b_end) * 0.5) / h
        dist = (center_frac - 0.44) / 0.24
        score = b_mass * math.exp(-(dist * dist))
        if score > best_score:
            best_score = score
            best_idx = idx

    b_start, b_end, _ = merged[best_idx]
    pad = max(14, int((b_end - b_start) * 0.18))
    prev_end = merged[best_idx - 1][1] if best_idx > 0 else 0
    next_start = merged[best_idx + 1][0] if best_idx + 1 < len(merged) else h

    y0 = max(prev_end + 2 if best_idx > 0 else 0, b_start - pad)
    y1 = min(next_start - 2 if best_idx + 1 < len(merged) else h, b_end + pad)
    if y1 - y0 < 24:
        return arr, 0, h
    return arr[y0:y1, :], y0, y1


def _strip_left_label_stub(arr: np.ndarray, bg: float) -> np.ndarray:
    """Remove trailing `me:` / `e:` / `:` label fragments hugging the left border."""
    h, w = arr.shape
    if w < 220:
        return arr

    # Require enough vertical ink per column to ignore thin dotted baselines (~4-8px).
    thresh = max(35.0, bg - 42.0)
    col_counts = (arr < thresh).sum(axis=0)
    ink_cols = col_counts >= max(10, int(h * 0.08))

    first_ink = np.where(ink_cols[: max(30, int(w * 0.03))])[0]
    if len(first_ink) == 0:
        return arr

    max_stub_x = int(w * 0.11)
    x = int(first_ink[0])
    # Walk across the printed tail (allowing small inter-letter gaps up to 16px, e.g. between `e` and `:`).
    while x < max_stub_x:
        if ink_cols[x]:
            x += 1
        else:
            look = min(max_stub_x, x + 22)
            if ink_cols[x:look].any():
                x += 1
            else:
                break

    min_gap = max(18, int(h * 0.12))
    gap_end = x
    while gap_end < min(w, x + min_gap + 120) and not ink_cols[gap_end]:
        gap_end += 1

    if (gap_end - x) >= min_gap and gap_end < int(w * 0.35):
        cut = max(x + 4, gap_end - 12)
        return arr[:, cut:]

    return arr


def _strip_far_right_bleed(arr: np.ndarray, bg: float) -> np.ndarray:
    """Drop isolated right-margin printed bleed (e.g. `Wohnu`) after a huge gap."""
    h, w = arr.shape
    if w < 400:
        return arr

    thresh = max(35.0, bg - 42.0)
    col_counts = (arr < thresh).sum(axis=0)
    ink_cols = col_counts >= max(4, int(h * 0.03))

    # Find contiguous horizontal ink spans.
    spans: list[tuple[int, int]] = []
    in_span = False
    s = 0
    for x in range(w):
        if ink_cols[x] and not in_span:
            in_span = True
            s = x
        elif not ink_cols[x] and in_span:
            in_span = False
            spans.append((s, x))
    if in_span:
        spans.append((s, w))

    if len(spans) < 2:
        return arr

    # If the final span sits in the rightmost ~20% of the strip (e.g. `Wohn` /
    # `Wohnu` / `Wo` / `V`) and is preceded by a wide whitespace gap after the
    # given name, drop it so adjacent column labels never pollute the name line.
    last_s, last_e = spans[-1]
    prev_s, prev_e = spans[-2]
    last_w = last_e - last_s
    if (
        last_e >= int(w * 0.90)
        and last_s >= int(w * 0.76)
        and last_w <= int(w * 0.18)
        and (last_s - prev_e) >= int(w * 0.11)
    ):
        return arr[:, : min(w, prev_e + 24)]

    return arr


def _normalize_and_trim(arr: np.ndarray, target_height: int = 120) -> Image.Image:
    """Enhance faint microfilm ink, trim excess margins, add clean padding, resize."""
    h, w = arr.shape
    p_low = float(np.percentile(arr, 1.0))
    p_high = float(np.percentile(arr, 90.0))

    if p_high - p_low < 15.0:
        norm = arr.astype(np.float32)
    else:
        norm = np.clip((arr.astype(np.float32) - p_low) * (245.0 / (p_high - p_low)) + 10.0, 0.0, 255.0)
        # Boost very faint cursive strokes slightly without crushing dark print.
        if p_low > 95.0:
            norm = 255.0 * np.power(norm / 255.0, 1.25)

    out = np.clip(norm, 0, 255).astype(np.uint8)

    # Tight horizontal trim around foreground ink.
    fg = out < 215
    col_fg = fg.sum(axis=0) >= max(2, int(h * 0.015))
    xs = np.where(col_fg)[0]
    if len(xs) > 0:
        x0 = max(0, int(xs[0]) - 20)
        x1 = min(w, int(xs[-1]) + 20)
        out = out[:, x0:x1]

    # Add clean white border so CTC models have breathing room at line boundaries.
    pad_y = max(10, int(out.shape[0] * 0.08))
    pad_x = max(16, int(out.shape[0] * 0.12))
    canvas = np.full((out.shape[0] + 2 * pad_y, out.shape[1] + 2 * pad_x), 255, dtype=np.uint8)
    canvas[pad_y : pad_y + out.shape[0], pad_x : pad_x + out.shape[1]] = out

    img = Image.fromarray(canvas, mode="L")
    if target_height > 0 and img.height > target_height:
        new_w = max(32, int(round(img.width * (target_height / img.height))))
        img = img.resize((new_w, target_height), Image.Resampling.LANCZOS)

    return img


def preprocess_crop(src_path: str | Path, dst_path: str | Path, target_height: int = 120) -> dict:
    src = Path(src_path)
    dst = Path(dst_path)

    with Image.open(src) as im:
        gray = im.convert("L")
        w, h = gray.size
        if is_sliver(w, h):
            return {"ok": False, "reason": "sliver", "src": str(src), "w": w, "h": h}
        arr = np.asarray(gray, dtype=np.uint8)

    bg = float(np.percentile(arr, 85))
    arr = _remove_right_column_rule(arr, bg)
    arr = _mask_horizontal_bars(arr, bg)
    arr, y0, y1 = _isolate_primary_band(arr, bg)
    arr = _strip_left_label_stub(arr, bg)
    arr = _strip_far_right_bleed(arr, bg)

    cleaned = _normalize_and_trim(arr, target_height=target_height)
    dst.parent.mkdir(parents=True, exist_ok=True)
    cleaned.save(dst, format="PNG", optimize=True)

    return {
        "ok": True,
        "src": str(src),
        "dst": str(dst),
        "orig": [w, h],
        "out": [cleaned.width, cleaned.height],
        "band_y": [y0, y1],
    }


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "--batch":
        if len(argv) < 3:
            print("Usage: htr-preprocess.py --batch jobs.jsonl [--height 120]", file=sys.stderr)
            return 2
        target_height = 120
        if "--height" in argv:
            idx = argv.index("--height")
            target_height = int(argv[idx + 1])
        jobs_path = Path(argv[2])
        results = []
        for raw in jobs_path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line:
                continue
            job = json.loads(line)
            results.append(preprocess_crop(job["src"], job["dst"], target_height=target_height))
        print(json.dumps({"processed": len(results), "results": results}))
        return 0

    if len(argv) < 3:
        print("Usage: htr-preprocess.py <input.png> <output.png> [--height 120]", file=sys.stderr)
        return 2

    target_height = 120
    if "--height" in argv:
        idx = argv.index("--height")
        target_height = int(argv[idx + 1])

    res = preprocess_crop(argv[1], argv[2], target_height=target_height)
    print(json.dumps(res))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
