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

from ..engine.render import table_grid
from ..ir import BoundingBox, DocumentChunk, ParseWarning

#: Fewer characters than this match by accident anywhere in a long document, so
#: a short quote only counts inside the block the model named.
_MIN_GLOBAL_MATCH = 8
_NUMBER = re.compile(r"(?<![\w.,])(?:\(\s*)?[-+−]?\s*\d(?:[\d.,'\u00a0\u202f ]*\d)?\s*\)?(?![\w.,])")
_MONTHS = ("january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december")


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
    def __init__(self, chunks: list[DocumentChunk], suspicious: list[ParseWarning] | None = None) -> None:
        self._chunks = {c.chunk_id: c for c in chunks}
        self._folded = {c.chunk_id: fold(source_text(c)) for c in chunks}
        self._hidden: dict[int | None, list[str]] = {}
        for warning in suspicious or []:
            self._hidden.setdefault(warning.page_number, []).append(fold(warning.source_text or ""))

    def is_suspicious(self, evidence: Evidence) -> bool:
        """Whether any telling word of the quote also appears in text a reader cannot see.

        A warning that names no text covers its whole page. Matching words rather
        than positions errs towards "inferred" when the text also appears visibly.
        """
        hidden = self._hidden.get(evidence.chunk.page_number, [])
        words = [fold(word) for word in evidence.source_text.split()]
        telling = [w for w in words if len(w) > 3 or any(c.isdigit() for c in w)] or [fold(evidence.source_text)]
        return any(not text or any(word and word in text for word in telling) for text in hidden)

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


def source_text(chunk: DocumentChunk) -> str:
    label = {"header": "[Header] ", "footer": "[Footer] "}.get(chunk.type, "")
    if chunk.table is not None:
        return label + "\n" + "\n".join(" | ".join(row) for row in table_grid(chunk.table))
    if chunk.form is not None:
        checked = "" if chunk.form.checked is None else ("checked" if chunk.form.checked else "unchecked")
        state = chunk.form.value or "" if chunk.form.checked is None else checked
        return label + f"{chunk.form.label or chunk.form.name}: {state}"
    if chunk.type == "heading":
        return label + f"{'#' * (chunk.heading_level or 1)} {chunk.text}"
    body = "\n".join(chunk.items) if chunk.items else chunk.text
    return label + body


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
    raw = token.strip()
    negative = raw.startswith("(") and raw.endswith(")")
    raw = raw.strip("() ").replace("−", "-")
    sign = -1 if negative or raw.startswith("-") else 1
    raw = raw.lstrip("+-")
    digits = re.sub(r"[\s'\u00a0\u202f]", "", raw)
    options = {digits.replace(",", ""), digits.replace(".", "").replace(",", ".")}
    found: set[float] = set()
    for option in options:
        try:
            found.add(sign * float(option))
        except ValueError:
            continue
    return found


def supports(value: Any, kind: str, quote: str) -> bool:
    """Whether ``value`` can be read directly out of ``quote``.

    False does not mean wrong: "forty two" supports 42 for a reader. It means
    the value was inferred, and the result says so.
    """
    if kind in ("number", "integer"):
        expected = float(value)
        return any(abs(expected - n) < 1e-9 * max(1.0, abs(n)) for t in _NUMBER.findall(quote) for n in readings(t.strip()))
    if kind == "date":
        try:
            day = date.fromisoformat(value)
        except (TypeError, ValueError):
            return False
        return day in _date_readings(quote)
    if kind == "boolean":
        return False
    needle = _tokens(str(value))
    haystack = _tokens(quote)
    return bool(needle) and any(haystack[i : i + len(needle)] == needle for i in range(len(haystack) - len(needle) + 1))


def _tokens(text: str) -> list[str]:
    normalized = unicodedata.normalize("NFKD", text).casefold()
    return re.findall(r"[^\W_]+", normalized, flags=re.UNICODE)


def _date_readings(text: str) -> set[date]:
    """Parse only unambiguous numeric dates or dates with a named month."""
    normalized = unicodedata.normalize("NFKD", text).casefold()
    found: set[date] = set()
    month_alt = "|".join(_MONTHS)
    for match in re.finditer(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+({month_alt})\s+(\d{{4}})\b", normalized):
        day, month_name, year = match.groups()
        _add_date(found, year, str(_MONTHS.index(month_name) + 1), day)
    for match in re.finditer(rf"\b({month_alt})\s+(\d{{1,2}})(?:st|nd|rd|th)?,?\s+(\d{{4}})\b", normalized):
        month_name, day, year = match.groups()
        _add_date(found, year, str(_MONTHS.index(month_name) + 1), day)
    for match in re.finditer(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b", normalized):
        year, month, day = match.groups()
        _add_date(found, year, month, day)
    for match in re.finditer(r"\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})\b", normalized):
        first, second, year_text = map(int, match.groups())
        if first != second:  # Day/month ordering is unknown without a locale.
            continue
        year = 2000 + year_text if year_text < 100 else year_text
        _add_date(found, str(year), str(first), str(second))
    return found


def _add_date(found: set[date], year: str, month: str, day: str) -> None:
    try:
        found.add(date(int(year), int(month), int(day)))
    except ValueError:
        return
