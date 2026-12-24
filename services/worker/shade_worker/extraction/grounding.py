"""Check a model's claim against the document it was made about.

The model says "this value, from this quote, in this block". Nothing here trusts
that: the quote has to be found in the document, and the value has to be legible
in the quote, before a value is reported as verified.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from datetime import date
from typing import Any

from ..ir import BoundingBox, DocumentChunk

#: Fewer characters than this match by accident anywhere in a long document, so
#: a short quote only counts inside the block the model named.
_MIN_GLOBAL_MATCH = 8
_NUMBER = re.compile(r"\d[\d.,'\u00a0\u202f ]*\d|\d")
_MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")


def fold(text: str) -> str:
    """Letters and digits only, so spacing, case and typography cannot differ."""
    decomposed = unicodedata.normalize("NFKD", text).casefold()
    return "".join(c for c in decomposed if c.isalnum())


@dataclass(frozen=True, slots=True)
class Evidence:
    chunk: DocumentChunk
    bounding_box: BoundingBox
    source_text: str


class DocumentIndex:
    def __init__(self, chunks: list[DocumentChunk]) -> None:
        self._chunks = {c.chunk_id: c for c in chunks}
        self._folded = {c.chunk_id: fold(_full_text(c)) for c in chunks}

    def locate(self, block_id: str, quote: str) -> Evidence | None:
        needle = fold(quote)
        if not needle:
            return None
        named = block_id.strip().strip("[]")
        if named in self._chunks and needle in self._folded[named]:
            return _evidence(self._chunks[named], needle, quote)
        if len(needle) < _MIN_GLOBAL_MATCH:
            return None
        hits = [key for key, text in self._folded.items() if needle in text]
        return _evidence(self._chunks[hits[0]], needle, quote) if hits else None


def _full_text(chunk: DocumentChunk) -> str:
    if chunk.table is not None:
        return "\n".join(c.text for c in chunk.table.cells)
    if chunk.form is not None:
        checked = "" if chunk.form.checked is None else ("checked" if chunk.form.checked else "unchecked")
        return " ".join(filter(None, (chunk.form.label, chunk.form.name, chunk.form.value, checked)))
    return "\n".join(chunk.items) if chunk.items else chunk.text


def _evidence(chunk: DocumentChunk, needle: str, quote: str) -> Evidence:
    """Narrow the box from the block to the cells or lines that hold the quote."""
    parts: list[tuple[str, BoundingBox | None]] = []
    if chunk.table is not None:
        parts = [(fold(c.text), c.bounding_box) for c in chunk.table.cells]
        exact = [box for text, box in parts if box and needle in text]
        if exact:
            return Evidence(chunk, exact[0], quote)
    else:
        parts = [(fold(line.text), line.bounding_box) for line in chunk.lines]
    joined = "".join(text for text, _ in parts)
    start = joined.find(needle)
    boxes: list[BoundingBox] = []
    if start >= 0:
        position = 0
        for text, box in parts:
            if box and position < start + len(needle) and position + len(text) > start:
                boxes.append(box)
            position += len(text)
    return Evidence(chunk, _union(boxes) if boxes else chunk.bounding_box, quote)


def _union(boxes: list[BoundingBox]) -> BoundingBox:
    x0, y0 = min(b.x for b in boxes), min(b.y for b in boxes)
    x1, y1 = max(b.x + b.width for b in boxes), max(b.y + b.height for b in boxes)
    return BoundingBox(x=x0, y=y0, width=round(x1 - x0, 5), height=round(y1 - y0, 5))


def readings(token: str) -> set[float]:
    """Every number ``token`` could be, since "1.234" depends on the locale."""
    digits = re.sub(r"[\s'\u00a0\u202f]", "", token)
    options = {digits.replace(",", ""), digits.replace(".", "").replace(",", ".")}
    found: set[float] = set()
    for option in options:
        try:
            found.add(float(option))
        except ValueError:
            continue
    return found


def supports(value: Any, kind: str, quote: str) -> bool:
    """Whether ``value`` can be read directly out of ``quote``.

    False does not mean wrong: "forty two" supports 42 for a reader. It means
    the value was inferred, and the result says so.
    """
    if kind in ("number", "integer"):
        return any(abs(abs(float(value)) - n) < 1e-9 * max(1.0, n) for t in _NUMBER.findall(quote) for n in readings(t.strip()))
    if kind == "date":
        try:
            day = date.fromisoformat(value)
        except (TypeError, ValueError):
            return False
        numbers = {int(n) for n in re.findall(r"\d+", quote)}
        month = day.month in numbers or _MONTHS[day.month - 1] in quote.casefold()
        return day.day in numbers and month and bool({day.year, day.year % 100} & numbers)
    if kind == "boolean":
        return False
    needle = fold(str(value))
    return bool(needle) and needle in fold(quote)
