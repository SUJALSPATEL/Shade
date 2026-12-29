"""Digital pages: glyphs, ruled tables, figures, links and form fields.

pdfplumber supplies positioned glyphs with their fonts and the page's vector
paths. Its reading order is not used: ``layout`` decides that.
"""

from __future__ import annotations

import math
import re
import unicodedata
from typing import Any

from .geometry import Box, Cell, FigureRegion, FormField, Link, Segment, TableRegion, union

#: A horizontal gap this many ems wide separates columns or cells, not words.
SEGMENT_GAP_EM = 1.0
_MARKER = re.compile(r"^(?:[\u2022\u25cf\u25aa\u2023\u25e6\u2013\-*]|\(?(?:\d{1,3}|[a-zA-Z])[.)])$")
_BOLD = re.compile(r"bold|black|heavy|demi|medi$|cmbx|sfbx", re.I)
_ITALIC = re.compile(r"italic|oblique", re.I)
#: WinAnsiEncoding maps its unused codes to a bullet (ISO 32000-1, Annex D.2),
#: but pdfminer reports them as unmapped glyph ids.
_WINANSI_BULLETS = re.compile(r"\(cid:(?:127|129|141|143|144|157)\)")
_URL = re.compile(r"^(?:https?://|mailto:)", re.I)


def _box(obj: dict[str, Any], origin: tuple[float, float]) -> Box:
    ox, oy = origin
    return Box(obj["x0"] - ox, obj["top"] - oy, obj["x1"] - ox, obj["bottom"] - oy)


def extract_vertical_text(page: Any, origin: tuple[float, float]) -> list[Segment]:
    """Text rotated a quarter turn: margin stamps, side labels, chart axes.

    Read glyph by glyph it would scatter single letters through the body, so it
    is assembled along its own direction and kept apart from the main flow.
    """
    glyphs = [c for c in page.chars if not c["upright"] and _vertical_angle(c) and c["text"].strip()]
    strips: list[list[dict[str, Any]]] = []
    for glyph in sorted(glyphs, key=lambda c: ((c["x0"] + c["x1"]) / 2, c["top"])):
        middle = (glyph["x0"] + glyph["x1"]) / 2
        if strips and abs((strips[-1][0]["x0"] + strips[-1][0]["x1"]) / 2 - middle) < 0.4 * glyph["size"]:
            strips[-1].append(glyph)
        else:
            strips.append([glyph])
    segments: list[Segment] = []
    for strip in strips:
        upward = sum(1 if c["matrix"][1] > 0 else -1 for c in strip) >= 0
        strip.sort(key=lambda c: -c["bottom"] if upward else c["top"])
        run = [strip[0]]
        text = strip[0]["text"]

        def close() -> None:
            segments.append(
                Segment(text, union(_box(c, origin) for c in run), float(run[0]["size"]), bool(_BOLD.search(run[0]["fontname"])))
            )

        for glyph in strip[1:]:
            last = run[-1]
            gap = last["top"] - glyph["bottom"] if upward else glyph["top"] - last["bottom"]
            if gap > 2 * glyph["size"]:
                close()
                run, text = [glyph], glyph["text"]
                continue
            text += (" " if gap > 0.12 * glyph["size"] else "") + glyph["text"]
            run.append(glyph)
        text = _logical_rtl(text)
        close()
    return segments


def _vertical_angle(glyph: dict[str, Any]) -> bool:
    """Accept quarter-turn glyphs; diagonal watermark glyphs are not body text."""
    matrix = glyph.get("matrix") or (1, 0, 0, 1, 0, 0)
    angle = abs(math.degrees(math.atan2(matrix[1], matrix[0]))) % 180
    return abs(angle - 90) <= 15


def _logical_rtl(text: str) -> str:
    """Restore reversed RTL runs while preserving embedded LTR number runs."""
    chars = list(text)
    index = 0
    while index < len(chars):
        if unicodedata.bidirectional(chars[index]) not in {"R", "AL", "AN"}:
            index += 1
            continue
        end = index + 1
        while end < len(chars) and unicodedata.bidirectional(chars[end]) in {"R", "AL", "AN", "NSM"}:
            end += 1
        chars[index:end] = reversed(chars[index:end])
        index = end
    return "".join(chars)


def extract_words(page: Any, origin: tuple[float, float]) -> list[Segment]:
    if any(not c["upright"] for c in page.chars):
        page = page.filter(lambda o: o.get("object_type") != "char" or o["upright"])
    words = page.extract_words(
        extra_attrs=["fontname", "size"], keep_blank_chars=False, x_tolerance_ratio=0.18
    )
    return [
        Segment(
            text=_logical_rtl(_WINANSI_BULLETS.sub("\u2022", w["text"])),
            box=_box(w, origin),
            size=float(w["size"]),
            bold=bool(_BOLD.search(w["fontname"])),
            italic=bool(_ITALIC.search(w["fontname"])),
        )
        for w in words
        if w["text"].strip()
    ]


def _raised(base: Segment, word: Segment) -> bool:
    return (
        word.confidence is None
        and word.size < 0.8 * base.size
        and word.box.bottom < base.box.bottom - 0.12 * base.size
        and bool(re.fullmatch(r"[-\u2212+]?[0-9A-Za-z]{1,4}", word.text))
    )


def join_words(words: list[Segment]) -> Segment:
    """Merge words already known to share a line, weighting style by length."""
    words = sorted(words, key=lambda w: w.box.x0)
    pieces: list[str] = []
    for index, word in enumerate(words):
        previous = words[index - 1] if index else None
        if previous is not None and word.box.x0 - previous.box.x1 > 0.08 * word.size:
            pieces.append(" ")
        elif previous is not None and _raised(previous, word):
            # Flattening "10" + raised "19" to "1019" would change the number.
            pieces.append("^")
        pieces.append(word.text)
    total = sum(len(w.text) for w in words) or 1
    scores = [w.confidence for w in words if w.confidence is not None]
    return Segment(
        text="".join(pieces),
        box=union(w.box for w in words),
        size=max(words, key=lambda w: len(w.text)).size,
        bold=sum(len(w.text) for w in words if w.bold) / total > 0.6,
        italic=sum(len(w.text) for w in words if w.italic) / total > 0.6,
        confidence=min(scores) if scores else None,
    )


def group_rows(segments: list[Segment]) -> list[list[Segment]]:
    """Cluster segments whose vertical extents overlap by more than half."""
    rows: list[list[Segment]] = []
    for segment in sorted(segments, key=lambda s: (s.box.mid_y, s.box.x0)):
        if rows:
            reference = rows[-1][0].box
            overlap = min(reference.bottom, segment.box.bottom) - max(reference.top, segment.box.top)
            if overlap > 0.5 * min(reference.height, segment.box.height):
                rows[-1].append(segment)
                continue
        rows.append([segment])
    return [sorted(row, key=lambda s: s.box.x0) for row in rows]


def words_to_segments(words: list[Segment], gap_em: float = SEGMENT_GAP_EM) -> list[Segment]:
    segments: list[Segment] = []
    for row in group_rows(words):
        current = [row[0]]
        for word in row[1:]:
            gap = word.box.x0 - current[-1].box.x1
            limit = gap_em * max(word.size, current[-1].size)
            # "1." and a bullet belong to the text after them, however wide the tab.
            if len(current) == 1 and _MARKER.match(current[0].text):
                limit *= 3
            if gap > limit:
                segments.append(join_words(current))
                current = [word]
            else:
                current.append(word)
        segments.append(join_words(current))
    return segments


# ── Ruled tables ────────────────────────────────────────────────────────────


def _edges(values: list[float], tolerance: float = 2.0) -> list[float]:
    result: list[float] = []
    for value in sorted(values):
        if not result or value - result[-1] > tolerance:
            result.append(value)
    return result


def _nearest(edges: list[float], value: float) -> int:
    return min(range(len(edges)), key=lambda i: abs(edges[i] - value))


def cell_text(words: list[Segment]) -> str:
    return " ".join(join_words(row).text for row in group_rows(words)).strip()


def extract_ruled_tables(
    page: Any, words: list[Segment], origin: tuple[float, float]
) -> list[TableRegion]:
    ox, oy = origin
    tables: list[TableRegion] = []
    for found in page.find_tables():
        boxes = [Box(c[0] - ox, c[1] - oy, c[2] - ox, c[3] - oy) for c in found.cells]
        if len(boxes) < 4:
            continue
        xs = _edges([b.x0 for b in boxes] + [b.x1 for b in boxes])
        ys = _edges([b.top for b in boxes] + [b.bottom for b in boxes])
        rows, cols = len(ys) - 1, len(xs) - 1
        if rows < 2 or cols < 2:
            continue
        cells: list[Cell] = []
        bold: dict[int, list[bool]] = {}
        for box in boxes:
            row, col = _nearest(ys, box.top), _nearest(xs, box.x0)
            inside = [w for w in words if box.contains_center(w.box)]
            cells.append(
                Cell(
                    row=row,
                    col=col,
                    text=cell_text(inside) if inside else "",
                    row_span=max(1, _nearest(ys, box.bottom) - row),
                    col_span=max(1, _nearest(xs, box.x1) - col),
                    box=box,
                )
            )
            if inside:
                bold.setdefault(row, []).append(all(w.bold for w in inside))
        filled = sum(1 for c in cells if c.text)
        # A mostly empty grid is a chart's gridlines or a decorative frame.
        if filled < 2 or filled / len(cells) < 0.35:
            continue
        cells.sort(key=lambda c: (c.row, c.col))
        header_rows = 0
        for row in range(rows - 1):
            if bold.get(row) and all(bold[row]):
                header_rows += 1
            else:
                break
        table = TableRegion(union(boxes), cells, rows, cols, header_rows, "ruled")
        if header_rows == 0:
            table.header_rows = infer_header_rows(table)
        tables.append(table)
    return tables


def extract_rule_groups(page: Any, tables: list[TableRegion], origin: tuple[float, float]) -> list[list[Box]]:
    """Sets of three or more full-width horizontal rules with common ends.

    This is how typeset tables without vertical rules are drawn. The text
    between the first and last rule is a table; ``layout`` finds its columns.
    """
    rules: list[Box] = []
    for shape in [*page.lines, *page.rects, *page.curves]:
        box = _box(shape, origin)
        if box.height <= 2 and box.width > 60 and not any(t.box.contains_center(box, 3) for t in tables):
            rules.append(box)
    rules.sort(key=lambda b: b.top)
    groups: list[list[Box]] = []
    for rule in rules:
        home = next((g for g in groups if abs(g[-1].x0 - rule.x0) < 3 and abs(g[-1].x1 - rule.x1) < 3), None)
        if home is None:
            groups.append([rule])
        elif rule.top - home[-1].top > 3:
            home.append(rule)
    return [g for g in groups if len(g) >= 3]


def infer_header_rows(table: TableRegion) -> int:
    """One header row when the first row is all words and the body has numbers."""
    first = [c.text for c in table.cells if c.row == 0 and c.text]
    body = [c.text for c in table.cells if c.row > 0 and c.col > 0 and c.text]
    if not first or not body or any(re.search(r"\d", t) and not re.fullmatch(r"(?:Q[1-4]|(?:19|20)\d\d)(?: .*)?", t) for t in first):
        return 0
    numeric = sum(1 for t in body if re.search(r"\d", t))
    return 1 if numeric / len(body) > 0.4 else 0


# ── Figures ─────────────────────────────────────────────────────────────────


def extract_figures(
    page: Any, tables: list[TableRegion], origin: tuple[float, float], width: float, height: float
) -> list[FigureRegion]:
    page_area = width * height
    figures: list[FigureRegion] = []
    for image in page.images:
        box = _box(image, origin)
        box = Box(max(0, box.x0), max(0, box.top), min(width, box.x1), min(height, box.bottom))
        # Hairline and icon images are decoration; full-page ones are backgrounds.
        if box.width < 24 or box.height < 24 or not 0.005 < box.area / page_area < 0.9:
            continue
        figures.append(FigureRegion(box, "image"))
    figures.extend(_vector_figures(page, tables, figures, origin))
    return figures


def _vector_figures(
    page: Any, tables: list[TableRegion], images: list[FigureRegion], origin: tuple[float, float]
) -> list[FigureRegion]:
    """Cluster drawn paths that look like a chart or diagram.

    Straight rules and boxes are everywhere in ordinary documents, so a cluster
    only counts when it contains curves, slanted lines, or several filled bars.
    """
    marks: list[tuple[Box, bool]] = []
    for curve in page.curves:
        marks.append((_box(curve, origin), True))
    for line in page.lines:
        box = _box(line, origin)
        marks.append((box, box.width > 3 and box.height > 3))
    for rect in page.rects:
        box = _box(rect, origin)
        marks.append((box, bool(rect.get("fill")) and box.width > 4 and box.height > 4))
    marks = [
        m for m in marks
        if not any(t.box.contains_center(m[0], 2) for t in tables)
        and not any(i.box.contains_center(m[0], 2) for i in images)
    ]
    if not 4 <= len(marks) <= 5000:
        return []
    clusters: list[tuple[Box, int, int]] = []
    for box, distinctive in sorted(marks, key=lambda m: m[0].top):
        merged, total, special = box, 1, int(distinctive)
        remaining = []
        for other, count, marked in clusters:
            grown = Box(other.x0 - 14, other.top - 14, other.x1 + 14, other.bottom + 14)
            if (
                merged.x0 <= grown.x1 and merged.x1 >= grown.x0
                and merged.top <= grown.bottom and merged.bottom >= grown.top
            ):
                merged, total, special = union([merged, other]), total + count, special + marked
            else:
                remaining.append((other, count, marked))
        clusters = [*remaining, (merged, total, special)]
    return [
        FigureRegion(box, "vector")
        for box, total, special in clusters
        if special >= 4 and total >= 5 and box.width > 60 and box.height > 50
    ]


# ── Annotations ─────────────────────────────────────────────────────────────


def _text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, bytes):
        encoding = "utf-16" if value[:2] in (b"\xfe\xff", b"\xff\xfe") else "latin-1"
        return value.decode(encoding, "replace")
    name = getattr(value, "name", None)
    return str(name if name is not None else value)


def extract_annotations(
    page: Any, origin: tuple[float, float]
) -> tuple[list[FormField], list[Link]]:
    from pdfminer.pdftypes import resolve1

    fields: list[FormField] = []
    links: list[Link] = []
    for annotation in page.annots:
        url = annotation.get("uri")
        if url and _URL.match(url):
            links.append(Link(_box(annotation, origin), url))
            continue
        data = annotation.get("data") or {}
        if _text(resolve1(data.get("Subtype"))) != "Widget":
            continue
        # Field attributes may live on the widget or any ancestor.
        chain, node = [], data
        while node and len(chain) < 8:
            chain.append(node)
            node = resolve1(node.get("Parent"))

        def inherited(key: str) -> Any:
            return next((resolve1(n[key]) for n in chain if key in n), None)

        names = [_text(resolve1(n["T"])) for n in reversed(chain) if "T" in n]
        kind = _text(inherited("FT"))
        value = _text(inherited("V"))
        label = " ".join((_text(inherited("TU")) or "").split())[:200] or None
        flags = inherited("Ff") or 0
        checked: bool | None = None
        field_type = {"Tx": "text", "Ch": "choice", "Sig": "signature"}.get(kind or "", "other")
        if kind == "Btn":
            if flags & (1 << 16):  # push button: no value to report
                continue
            field_type = "radio" if flags & (1 << 15) else "checkbox"
            state = _text(resolve1(data.get("AS"))) or value
            checked = state not in (None, "Off")
        if kind == "Sig":
            value = "signed" if inherited("V") else None
        fields.append(
            FormField(_box(annotation, origin), ".".join(n for n in names if n) or "unnamed", value or None, field_type, checked, label)  # type: ignore[arg-type]
        )
    return fields, links
