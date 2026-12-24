"""Metrics comparing an engine result with a sample's ground truth."""

from __future__ import annotations

import re
from collections import Counter
from difflib import SequenceMatcher

from shade_worker.engine.pipeline import ParsedDocument
from shade_worker.engine.render import table_grid
from shade_worker.ir import FURNITURE_TYPES, DocumentChunk

from .corpus import Expected, Sample


def words(text: str) -> list[str]:
    return re.findall(r"\w+", text.lower())


def _ratio(hit: float, total: float) -> float | None:
    return round(hit / total, 4) if total else None


def _similar(a: str, b: str) -> float:
    return SequenceMatcher(None, words(a), words(b), autojunk=False).ratio()


def predicted_tables(chunks: list[DocumentChunk]) -> list[list[list[str]]]:
    """Tables as dense grids, with multi-page tables joined."""
    groups: dict[str, list[list[str]]] = {}
    for chunk in chunks:
        if chunk.table is None:
            continue
        table = chunk.table.model_copy(update={"header_rows": 0})
        key = chunk.group_id or chunk.chunk_id
        groups.setdefault(key, []).extend(table_grid(table)[chunk.repeated_header_rows :])
    return list(groups.values())


def _table_accuracy(expected: list[list[str]], got: list[list[str]]) -> float:
    """Share of expected cells found at the same row and column."""
    total = sum(len(row) for row in expected)
    same = sum(
        1 for r, row in enumerate(expected) for c, value in enumerate(row)
        if r < len(got) and c < len(got[r]) and words(got[r][c]) == words(value)
    )
    extra = max(0, sum(len(row) for row in got) - total)
    return same / (total + extra)


def score(sample: Sample, result: ParsedDocument) -> dict[str, float | None]:
    body = [c for c in result.chunks if c.type not in FURNITURE_TYPES and c.type != "form_field"]
    expected_words = words(" ".join(b.text for b in sample.blocks))
    got_words = words(" ".join(c.text for c in body if not c.repeated_header_rows) + " " + " ".join(
        cell.text for c in body if c.repeated_header_rows and c.table
        for cell in c.table.cells if cell.row >= c.repeated_header_rows
    ))
    common = sum((Counter(expected_words) & Counter(got_words)).values())

    # Order: longest common subsequence blocks over a flattened reading.
    flat = words(" ".join(_without_repeats(c) for c in body))
    matcher = SequenceMatcher(None, expected_words, flat, autojunk=False)
    in_order = sum(m.size for m in matcher.get_matching_blocks())

    headings = [b for b in sample.blocks if b.type == "heading"]
    found = [c for c in body if c.type == "heading"]
    hits = [(e, c) for e in headings if (c := next((c for c in found if _similar(c.text, e.text) > 0.8), None))]

    located = typed = attributed = matched = 0
    boxed = [e for e in sample.blocks if e.box and e.type != "figure"]
    for block in boxed:
        chunk = _match(block, body)
        if chunk is None:
            continue
        matched += 1
        attributed += chunk.page_number == block.page
        typed += chunk.type == block.type
        located += _covers(block, chunk)

    figures = [b for b in sample.blocks if b.type == "figure"]
    tables = predicted_tables(result.chunks)
    accuracy = [
        max((_table_accuracy(table, got) for got in tables), default=0.0) for table in sample.tables
    ]
    forms = {c.form.name: c.form.value for c in result.chunks if c.form}
    form_hits = sum(
        1 for name, value in sample.form_fields.items() if name in forms and (forms[name] or "").lower() in (value.lower(), "yes")
    )
    ranges_ok = all(
        c.markdown_start is not None and words(result.markdown[c.markdown_start : c.markdown_end])[:3]
        == words(_first_words(c))[:3]
        for c in body if c.type in ("paragraph", "heading", "list")
    )
    return {
        "text_recall": _ratio(common, len(expected_words)),
        "text_precision": _ratio(common, len(got_words)),
        "reading_order": _ratio(in_order, len(expected_words)),
        "heading_recall": _ratio(len(hits), len(headings)),
        "heading_precision": _ratio(len(hits), len(found)) if found else (1.0 if not headings else 0.0),
        "heading_level": _ratio(sum(e.level == c.heading_level for e, c in hits), len(hits)),
        "block_type": _ratio(typed, matched),
        "page_attribution": _ratio(attributed, matched),
        "box_accuracy": _ratio(located, matched),
        "table_cells": _ratio(sum(accuracy), len(accuracy)),
        "table_count_error": float(abs(len(tables) - len(sample.tables))),
        "figure_recall": _ratio(sum(any(_covers(f, c) for c in body if c.type == "figure") for f in figures), len(figures)),
        "form_fields": _ratio(form_hits, len(sample.form_fields)),
        "furniture_leaks": float(sum(result.markdown.count(f) for f in sample.furniture)),
        "ranges_valid": float(ranges_ok),
    }


def _without_repeats(chunk: DocumentChunk) -> str:
    if chunk.table is None:
        return chunk.text
    return " ".join(c.text for c in chunk.table.cells if c.row >= chunk.repeated_header_rows)


def _first_words(chunk: DocumentChunk) -> str:
    text = chunk.items[0] if chunk.items else chunk.text
    # Unordered markers carry no words; ordered ones are kept in the Markdown.
    return text


def _match(block: Expected, chunks: list[DocumentChunk]) -> DocumentChunk | None:
    target = " ".join(words(block.text))
    best, best_score = None, 0.55
    for chunk in chunks:
        text = " ".join(words(chunk.text))
        value = 1.0 if target and target in text else _similar(chunk.text, block.text)
        # Prefer the tightest chunk that contains the text.
        value -= min(0.3, abs(len(text) - len(target)) / 20_000)
        if value > best_score:
            best, best_score = chunk, value
    return best


def _covers(block: Expected, chunk: DocumentChunk) -> bool:
    """Whether the chunk's box and the drawn position agree vertically and overlap."""
    assert block.box is not None
    x, y, w, h = block.box
    box = chunk.bounding_box
    overlap_y = min(y + h, box.y + box.height) - max(y, box.y)
    overlap_x = min(x + w, box.x + box.width) - max(x, box.x)
    return overlap_x > 0 and overlap_y >= 0.6 * min(h, box.height)
