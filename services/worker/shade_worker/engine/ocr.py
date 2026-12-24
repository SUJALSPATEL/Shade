"""Scanned pages: RapidOCR (PP-OCR models on ONNX Runtime, CPU).

The models ship inside the wheel, so nothing is downloaded at run time. The
bundled recogniser covers English and Chinese; accented Latin text comes back
with missing diacritics and other scripts are not supported.
"""

from __future__ import annotations

import logging
import re
from functools import lru_cache
from typing import Any

from .geometry import Box, Segment

OCR_DPI = 200
#: Longest rendered side. Bounds memory on poster-sized pages.
MAX_SIDE_PIXELS = 3600
#: Lines the recogniser itself scored below this are noise more often than text.
MIN_CONFIDENCE = 0.5

#: The recogniser often drops the thin space after a list or clause number.
_TIGHT_NUMBER = re.compile(r"^(\(?\d{1,2}(?:\.\d{1,2})*[.)])(?=[A-Z])")
_BULLET_GLYPH = re.compile(r"^[\u00b7\u30fb\u25cf\u2022]\s*(?=\S)")


def _type_size(box: Box, text: str) -> float:
    """Estimate the font size of a recognised line.

    Box height alone swings by 30% with ascenders, descenders and padding. Mean
    advance width is steadier once a line has a few characters, so use both.
    """
    from_height = box.height * 0.79
    if len(text) < 6:
        return from_height
    from_width = box.width / len(text) / 0.455
    return float((from_height * min(max(from_width, 0.6 * from_height), 1.6 * from_height)) ** 0.5)


@lru_cache(maxsize=1)
def _engine() -> Any:
    from rapidocr import RapidOCR

    logging.getLogger("RapidOCR").setLevel(logging.ERROR)
    return RapidOCR()


def recognise(pdfium_page: Any, width: float, height: float) -> list[Segment]:
    scale = min(OCR_DPI / 72, MAX_SIDE_PIXELS / max(width, height))
    bitmap = pdfium_page.render(scale=scale)
    try:
        result = _engine()(bitmap.to_numpy())
    finally:
        bitmap.close()
    if result.txts is None:
        return []
    segments = []
    for quad, text, score in zip(result.boxes, result.txts, result.scores):
        if not text.strip() or score < MIN_CONFIDENCE:
            continue
        xs, ys = [float(p[0]) / scale for p in quad], [float(p[1]) / scale for p in quad]
        box = Box(min(xs), min(ys), max(xs), max(ys))
        text = _BULLET_GLYPH.sub("\u2022 ", _TIGHT_NUMBER.sub(r"\1 ", text.strip()))
        segments.append(Segment(text, box, size=_type_size(box, text), confidence=round(float(score), 4)))
    return segments
