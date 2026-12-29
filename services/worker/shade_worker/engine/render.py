"""Markdown from the IR.

Every profile renders the same blocks in the same order; they differ only in
decoration, never by dropping content:

==============  =====================================================================
``standard``    Page markers, aligned GFM tables, image links. Block ranges refer here.
``agent``       Short ``[p4]`` markers, unpadded tables, figures as text.
``compact``     As ``agent`` without page markers; tables as tab-separated rows.
``full``        ``standard`` plus running headers, footers and page numbers.
==============  =====================================================================
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Literal

from ..ir import FURNITURE_TYPES, DocumentChunk, TableData

Profile = Literal["standard", "agent", "compact", "full"]
PROFILES: tuple[Profile, ...] = ("standard", "agent", "compact", "full")

_LEADING = re.compile(r"^(#{1,6}\s|>|[-+*]\s|\d+[.)]\s|```|\|)")
_ITEM_MARKER = re.compile(r"^(?:[\u2022\u25cf\u25aa\u2023\u25e6\u2013*-]|\(?(?:\d{1,3}|[a-z]|[ivx]{1,4})[.)])\s+")


def escape(text: str) -> str:
    """Stop document text from being read as Markdown structure.

    The comment escape matters most: page markers are comments, and a document
    must not be able to forge one.
    """
    text = text.replace("<!--", "&lt;!--")
    if _LEADING.match(text):
        text = re.sub(r"^(\d+)([.)])", r"\1\\\2", text) if text[0].isdigit() else f"\\{text}"
    return text


def _linked(chunk: DocumentChunk, text: str) -> str:
    for link in chunk.links or []:
        if link.text and link.text in text and ")" not in link.url and " " not in link.url:
            text = text.replace(link.text, f"[{link.text}]({link.url})", 1)
    return text


def table_grid(table: TableData) -> list[list[str]]:
    """Dense rows. A spanning header repeats over its columns; body spans do not,
    so a merged amount is never counted twice."""
    grid = [[""] * table.cols for _ in range(table.rows)]
    for cell in table.cells:
        columns = range(cell.col, min(table.cols, cell.col + cell.col_span))
        for col in columns if cell.row < table.header_rows else (cell.col,):
            grid[cell.row][col] = cell.text
    return grid


def flatten_header(rows: list[list[str]]) -> list[str]:
    header = []
    for column in zip(*rows):
        parts: list[str] = []
        for value in column:
            if value and value not in parts:
                parts.append(value)
        header.append(" ".join(parts))
    return header


def _numeric(values: Iterable[str]) -> bool:
    filled = [v for v in values if v]
    return bool(filled) and sum(bool(re.fullmatch(r"[-(]?[$\u20ac\u00a3]?[\d.,\s]+[%)a-zA-Z]{0,3}", v)) for v in filled) / len(filled) > 0.6


def _table(chunk: DocumentChunk, profile: Profile) -> str:
    assert chunk.table is not None
    table = chunk.table
    clean = lambda v: v.replace("<!--", "&lt;!--").replace("\n", " ")  # noqa: E731
    grid = [[clean(v) for v in row] for row in table_grid(table)]
    continued = chunk.group_id is not None and chunk.group_id != f"table_{chunk.chunk_id}"
    if continued:
        body, header = grid[chunk.repeated_header_rows :], None
    else:
        body = grid[table.header_rows :]
        header = flatten_header(grid[: table.header_rows]) if table.header_rows else [""] * table.cols

    if profile == "compact":
        rows = ([header] if header and any(header) else []) + body
        return "\n".join("\t".join(v.replace("\t", " ") for v in row) for row in rows)

    cells = lambda row: [v.replace("|", "\\|") for v in row]  # noqa: E731
    line = (lambda row: "|" + "|".join(cells(row)) + "|") if profile == "agent" else (
        lambda row: "| " + " | ".join(cells(row)) + " |"
    )
    out = []
    if header is not None:
        out.append(line(header))
        out.append(
            "|" + "|".join(["-"] * table.cols) + "|" if profile == "agent"
            else "| " + " | ".join("---:" if _numeric(c) else "---" for c in (zip(*body) if body else header)) + " |"
        )
    out.extend(line(row) for row in body)
    return "\n".join(out)


def _block(chunk: DocumentChunk, profile: Profile) -> str:
    rich = profile in ("standard", "full")
    match chunk.type:
        case "heading":
            return f"{'#' * (chunk.heading_level or 1)} {chunk.text.replace('<!--', '&lt;!--')}"
        case "list":
            items = [_ITEM_MARKER.sub("", item, count=1).replace("<!--", "&lt;!--") for item in chunk.items or []]
            if chunk.ordered:
                # Keep the document's own numbering, including "(a)" and gaps.
                marks = [m.group(0).strip() if (m := _ITEM_MARKER.match(i)) else "1." for i in chunk.items or []]
                return _linked(chunk, "\n".join(f"{m if re.fullmatch(r'[0-9]+[.)]', m) else '- ' + m} {i}" for m, i in zip(marks, items)))
            return _linked(chunk, "\n".join(f"- {i}" for i in items))
        case "table":
            return _table(chunk, profile)
        case "figure":
            label = " ".join(chunk.text.split())
            if rich and chunk.asset:
                alt = re.sub(r"[\[\]]", "", label)[:300] or "Figure"
                return f"![{alt}](assets/{chunk.asset})"
            return f"[Figure{': ' + label if label else ''}]"
        case "caption":
            return f"*{chunk.text.replace('<!--', '&lt;!--')}*" if rich else escape(chunk.text)
        case "footnote":
            return f"> {chunk.text.replace('<!--', '&lt;!--')}" if rich else escape(chunk.text)
        case "form_field":
            assert chunk.form is not None
            label = (chunk.form.label or chunk.form.name.rsplit(".", 1)[-1]).replace("<!--", "&lt;!--")
            if chunk.form.checked is not None:
                return f"- [{'x' if chunk.form.checked else ' '}] {label}"
            return f"- {label}: {(chunk.form.value or '(blank)').replace('<!--', '&lt;!--')}"
        case _:
            return _linked(chunk, escape(chunk.text))


def render(chunks: list[DocumentChunk], profile: Profile = "standard", *, keep_furniture: bool = False) -> str:
    """Render ``chunks``; for the standard profile also record their ranges."""
    parts: list[str] = []
    position = 0
    page = 0
    previous: DocumentChunk | None = None
    pending_page_marker: int | None = None

    def emit(text: str) -> tuple[int, int]:
        nonlocal position
        start = position
        parts.append(text)
        position += len(text)
        return start, position

    for chunk in chunks:
        if profile == "standard":
            chunk.markdown_start = chunk.markdown_end = None
        if chunk.type in FURNITURE_TYPES and not (profile == "full" or keep_furniture):
            continue
        text = _block(chunk, profile)
        if not text.strip():
            continue
        joined = (
            previous is not None and chunk.type == "table" and chunk.group_id is not None
            and previous.group_id == chunk.group_id
        ) or (previous is not None and previous.type == chunk.type == "form_field")
        if joined:
            # A continued table stays one table; its page is in the JSON.
            emit("\n")
            if chunk.page_number != page:
                pending_page_marker = chunk.page_number
            page = chunk.page_number
        else:
            if parts:
                emit("\n\n")
            marker_page = pending_page_marker or (chunk.page_number if chunk.page_number != page else None)
            if marker_page is not None and profile != "compact":
                marker = f"[p{marker_page}]\n" if profile == "agent" else f"<!-- page: {marker_page} -->\n\n"
                emit(marker)
            pending_page_marker = None
            page = chunk.page_number
        start, end = emit(text)
        if profile == "standard":
            chunk.markdown_start, chunk.markdown_end = start, end
        previous = chunk
    return "".join(parts) + ("\n" if parts else "")
