"""Page layout: from loose text segments to typed blocks in reading order."""

from __future__ import annotations

import re
import statistics
from collections import Counter, defaultdict
from dataclasses import dataclass, field

from ..ir import ChunkType
from .geometry import (
    Box,
    Cell,
    FigureRegion,
    FormField,
    PageContent,
    Segment,
    TableRegion,
    union,
)
from .native import cell_text, group_rows, infer_header_rows, join_words

_BULLET = re.compile(r"^[\u2022\u25cf\u25aa\u2023\u25e6\u2013*-]\s+(?=\S)")
_NUMBERED = re.compile(r"^\(?(?:\d{1,3}|[a-z]|[ivx]{1,4})[.)]\s+(?=\S)")
_CAPTION = re.compile(r"^(?:figure|fig\.|table|chart|exhibit)\s+\d+", re.I)
_FOLIO = re.compile(r"^(?:page\s+)?(?:\d{1,4}|[ivxlc]{1,6})(?:\s*(?:of|/)\s*\d{1,4})?$", re.I)
_FOOTNOTE = re.compile(r"^(?:\d{1,2}|[*\u2020\u2021])\s*\S")
_SECTION_NUMBER = re.compile(r"^(\d{1,2}(?:\.\d{1,2})*)\.?\s+\S")


@dataclass
class Block:
    type: ChunkType
    box: Box
    page: int
    lines: list[Segment] = field(default_factory=list)
    text: str = ""
    level: int | None = None
    items: list[str] | None = None
    ordered: bool | None = None
    table: TableRegion | None = None
    figure: FigureRegion | None = None
    form: FormField | None = None

    @property
    def size(self) -> float:
        return statistics.median(line.size for line in self.lines) if self.lines else 0.0

    @property
    def bold(self) -> bool:
        return bool(self.lines) and all(line.bold for line in self.lines)


@dataclass
class _Item:
    """Something to be placed in reading order."""

    box: Box
    segment: Segment | None = None
    block: Block | None = None


# ── Furniture ───────────────────────────────────────────────────────────────


def split_furniture(pages: list[PageContent]) -> dict[int, list[Block]]:
    """Remove running headers, footers and folios from ``pages``.

    A line is furniture when the same text, ignoring digits, sits at the same
    height in the page margin on several pages. A single page offers no
    repetition to go on, so there only a bare folio at the very bottom counts.
    """
    seen: dict[tuple[str, int], set[int]] = defaultdict(set)
    margins: dict[int, list[Segment]] = {}
    for page in pages:
        margins[page.number] = [
            s for s in page.segments
            if s.box.bottom < page.height * 0.09 or s.box.top > page.height * 0.91
        ]
        for segment in margins[page.number]:
            seen[_furniture_key(segment, page.height)].add(page.number)

    needed = max(2, min(3, len(pages)))
    found: dict[int, list[Block]] = {}
    for page in pages:
        blocks: list[Block] = []
        for segment in margins[page.number]:
            key, slot = _furniture_key(segment, page.height)
            repeats = len(seen[(key, slot)] | seen[(key, slot - 1)] | seen[(key, slot + 1)])
            folio = bool(_FOLIO.match(segment.text)) and segment.box.top > page.height * 0.91
            if repeats < needed and not folio:
                continue
            kind: ChunkType = (
                "page_number" if _FOLIO.match(segment.text)
                else "header" if segment.box.top < page.height / 2 else "footer"
            )
            blocks.append(Block(kind, segment.box, page.number, [segment], segment.text))
        removed = {id(b.lines[0]) for b in blocks}
        page.segments = [s for s in page.segments if id(s) not in removed]
        found[page.number] = blocks
    return found


def _furniture_key(segment: Segment, height: float) -> tuple[str, int]:
    # Only folios are allowed to vary by digits. A repeated invoice total or
    # transaction row is body data even when its numeric value changes.
    text = "#" if _FOLIO.match(segment.text) else segment.text.casefold()
    return text, round(segment.box.mid_y / height * 100)


# ── Regions ─────────────────────────────────────────────────────────────────


def layout_page(page: PageContent) -> list[Block]:
    """Blocks of one page in reading order, with headings not yet decided."""
    fixed: list[Block] = []
    for rules in page.rule_groups:
        found = _ruled_rows_table(page, rules)
        if found is not None:
            page.tables.append(found)
    for table in page.tables:
        fixed.append(Block("table", table.box, page.number, table=table))
    for figure in page.figures:
        fixed.append(Block("figure", figure.box, page.number, figure=figure))
    for form in page.form_fields:
        value = form.value or ""
        if form.checked is not None:
            value = "checked" if form.checked else "unchecked"
        fixed.append(
            Block("form_field", form.box, page.number, text=f"{form.name}: {value}".strip(), form=form)
        )

    loose: list[Segment] = []
    for segment in page.segments:
        owner = next((b for b in fixed if b.type in ("table", "figure") and b.box.contains_center(segment.box, 1)), None)
        if owner is None:
            loose.append(segment)
        elif owner.figure is not None:
            owner.figure.text = f"{owner.figure.text} {segment.text}".strip()
        elif owner.table is not None:
            cells = [cell for cell in owner.table.cells if cell.box is not None]
            if cells:
                center_x, center_y = (segment.box.x0 + segment.box.x1) / 2, segment.box.mid_y
                nearest = min(
                    cells,
                    key=lambda cell: (
                        ((cell.box.x0 + cell.box.x1) / 2 - center_x) ** 2
                        + (cell.box.mid_y - center_y) ** 2
                    ),
                )
                nearest.text = f"{nearest.text} {segment.text}".strip()
            else:
                loose.append(segment)
    aside: list[Block] = []
    for segment in page.vertical:
        figure = next((b.figure for b in fixed if b.figure and b.box.contains_center(segment.box, 4)), None)
        if figure is not None:
            figure.text = f"{figure.text} {segment.text}".strip()
        else:
            aside.append(Block("paragraph", segment.box, page.number, [segment], segment.text))
    for block in fixed:
        if block.table is not None:
            block.text = "\n".join(
                " | ".join(c.text for c in block.table.cells if c.row == r) for r in range(block.table.rows)
            )
        elif block.figure is not None:
            block.text = block.figure.text

    items = [_Item(s.box, segment=s) for s in loose] + [_Item(b.box, block=b) for b in fixed]
    ordered = _order(items, page.number, depth=0)
    # Vertical text has no place in a horizontal reading order; it goes last.
    return [*(_finish(block, page) for block in ordered), *aside]


def _order(items: list[_Item], page: int, depth: int) -> list[Block]:
    """Recursively split a region into aligned tables, columns and plain flow."""
    if not items:
        return []
    if depth < 12:
        run = _aligned_table(items, page)
        if run is not None:
            found, above, below = run
            return [*_order(above, page, depth + 1), *found, *_order(below, page, depth + 1)]
        split = _columns(items)
        if split is not None:
            above, left, right, below = split
            return [
                *_order(above, page, depth + 1), *_order(left, page, depth + 1),
                *_order(right, page, depth + 1), *_order(below, page, depth + 1),
            ]
    return _flow(items, page)


def _columns(
    items: list[_Item],
) -> tuple[list[_Item], list[_Item], list[_Item], list[_Item]] | None:
    """Find the tallest band of the region divided by an uncrossed gutter."""
    ordered = sorted(items, key=lambda i: i.box.top)
    texts = [i for i in ordered if i.segment is not None]
    if len(texts) < 6:
        return None
    em = statistics.median(i.segment.size for i in texts if i.segment)

    # Gutters can only start at the right edge of something.
    edges = Counter(round(i.box.x1 / 4) * 4 for i in texts)
    starts = Counter(round(i.box.x0 / 4) * 4 for i in texts)
    candidates: set[float] = set()
    for start, count in starts.items():
        if count >= 3 and any(edge < start for edge in edges):
            candidates.add(start - max(3.0, 0.3 * em))

    best: tuple[float, list[_Item], float] | None = None
    for gutter in candidates:
        band: list[_Item] = []
        for item in [*ordered, None]:
            crosses = item is None or item.box.x0 < gutter - 1 < item.box.x1 - 2
            if not crosses:
                assert item is not None
                band.append(item)
                continue
            score = _band_score(band, gutter, em)
            if score and (best is None or score > best[0]):
                best = (score, band, gutter)
            band = []
    if best is None:
        return None

    _, band, gutter = best
    left = [i for i in band if i.box.x1 <= gutter + 2]
    right = [i for i in band if i.box.x1 > gutter + 2]
    # Columns start level. A one-sided line well above that is a title.
    start = max(min(i.box.top for i in left), min(i.box.top for i in right)) - 2.5 * em
    early = {id(i) for i in band if i.box.bottom < start}
    left = [i for i in left if id(i) not in early]
    right = [i for i in right if id(i) not in early]
    if not left or not right:
        return None
    inside = {id(i) for i in (*left, *right)}
    top = min(i.box.top for i in (*left, *right))
    rest = [i for i in ordered if id(i) not in inside]
    above = [i for i in rest if i.box.top < top]
    below = [i for i in rest if i.box.top >= top]
    return above, left, right, below


def _band_score(band: list[_Item], gutter: float, em: float) -> float:
    left = [i for i in band if i.box.x1 <= gutter + 2]
    right = [i for i in band if i.box.x1 > gutter + 2]
    if len(left) < 3 or len(right) < 3:
        return 0.0
    clearance = min(i.box.x0 for i in right) - max(i.box.x1 for i in left)
    if clearance < 0.7 * em:
        return 0.0
    a, b = union(i.box for i in left), union(i.box for i in right)
    shared = min(a.bottom, b.bottom) - max(a.top, b.top)
    if shared < 0.4 * min(a.height, b.height) or shared < 3 * em:
        return 0.0
    # Very narrow sides are list markers or line numbers, not columns.
    if min(a.width, b.width) < 5 * em:
        return 0.0
    return shared + clearance


# ── Tables without rules ────────────────────────────────────────────────────


def _ruled_rows_table(page: PageContent, rules: list[Box]) -> TableRegion | None:
    """A table bracketed by horizontal rules only, as typeset papers draw them."""
    frame = union(rules)
    inside = [s for s in page.segments if frame.contains_center(s.box)]
    rows = group_rows(inside)
    if len(rows) < 2 or len(inside) < 4:
        return None
    # Forms and reports also rule off sections. Those hold sentences or other
    # content; a table holds short cells and nothing else.
    lengths = sorted(len(s.text.split()) for s in inside)
    occupied = [t.box for t in page.tables] + [f.box for f in page.form_fields] + [f.box for f in page.figures]
    if lengths[int(len(lengths) * 0.8)] > 8 or any(frame.contains_center(box) for box in occupied):
        return None
    # The first interior rule that has text above it separates header from body.
    header_rows = 0
    for rule in rules[1:-1]:
        header_rows = sum(1 for row in rows if row[0].box.mid_y < rule.top)
        if header_rows:
            break
    table = _build_aligned(rows, header_rows=header_rows)
    if table is None:
        return None
    table.box = union([frame, table.box])
    used = {id(s) for s in inside}
    page.segments = [s for s in page.segments if id(s) not in used]
    return table


def _aligned_table(items: list[_Item], page: int) -> tuple[list[Block], list[_Item], list[_Item]] | None:
    """The first run of rows whose short cells line up in columns, or in groups side by side."""
    rows = group_rows([i.segment for i in items if i.segment is not None])
    index = 0
    while index < len(rows):
        end = index
        while end < len(rows) and len(rows[end]) >= 2 and (end == index or _near(rows[end - 1], rows[end])):
            end += 1
        run = rows[index:end]
        found = _run_blocks(run, page) if len(run) >= 3 else []
        if found:
            used = {id(s) for row in run for s in row}
            rest = [i for i in items if i.segment is None or id(i.segment) not in used]
            box = union(b.box for b in found)
            above = [i for i in rest if i.box.mid_y < box.mid_y]
            below = [i for i in rest if i.box.mid_y >= box.mid_y]
            # Something beside the run means these rows did not stand on their own.
            if not any(i.box.top < box.bottom - 2 and i.box.bottom > box.top + 2 for i in rest):
                return found, above, below
        index = max(end, index + 1)
    return None


def _run_blocks(run: list[list[Segment]], page: int) -> list[Block]:
    table = _build_aligned(run)
    if table is None:
        return []
    if not _merges_cells(table, run):
        block = Block("table", table.box, page, table=table)
        block.text = "\n".join(" | ".join(c.text for c in table.cells if c.row == r) for r in range(table.rows))
        return [block]
    return [Block("paragraph", union(s.box for s in group), page, group) for group in _side_by_side(run)]


def _merges_cells(table: TableRegion, run: list[list[Segment]]) -> bool:
    """Whether the grid is too coarse: separate pieces of a row sharing one cell."""
    pieces = sum(len(row) for row in run)
    filled = sum(1 for cell in table.cells if cell.text)
    return pieces - filled > 0.1 * pieces


def _side_by_side(run: list[list[Segment]]) -> list[list[Segment]]:
    """Groups set next to each other, such as authors with their affiliations.

    Each stretch of rows with the same number of pieces must form clean columns.
    Returns nothing when one does not, and the rows are then read line by line.
    """
    groups: list[list[Segment]] = []
    start = 0
    while start < len(run):
        end = start
        while end < len(run) and len(run[end]) == len(run[start]):
            end += 1
        columns = [list(column) for column in zip(*(sorted(row, key=lambda s: s.box.x0) for row in run[start:end]))]
        boxes = [union(s.box for s in column) for column in columns]
        if end - start < 2 or any(a.x1 >= b.x0 for a, b in zip(boxes, boxes[1:])):
            return []
        groups.extend(columns)
        start = end
    return groups


def _near(a: list[Segment], b: list[Segment]) -> bool:
    height = max(s.box.height for s in (*a, *b))
    return min(s.box.top for s in b) - max(s.box.bottom for s in a) < 1.6 * height


def _build_aligned(run: list[list[Segment]], header_rows: int | None = None) -> TableRegion | None:
    """Fit ``run`` to a grid. A known ``header_rows`` means rules already proved
    this is a table, so only the grid has to work out."""
    segments = [s for row in run for s in row]
    proven = header_rows is not None
    words = [len(s.text.split()) for s in segments]
    # Side-by-side prose also lines up; its fragments are just much longer.
    if not proven and (statistics.median(words) > 4 or max(words) > 14):
        return None
    if not proven and any(_BULLET.match(row[0].text) or row[0].text in "\u2022*-" for row in run):
        return None
    # Header cells may span columns, so where the header is known the body decides.
    # The fullest rows define the grid; sparser ones may hold cells that span it.
    body = (run[header_rows:] or run) if proven else run
    fullest = max(len(row) for row in body)
    shaping = [s for row in body if len(row) == fullest for s in row] if proven else segments
    columns: list[list[float]] = []
    for segment in sorted(shaping, key=lambda s: s.box.x0):
        if columns and segment.box.x0 < columns[-1][1] - 1:
            columns[-1][1] = max(columns[-1][1], segment.box.x1)
        else:
            columns.append([segment.box.x0, segment.box.x1])
    columns = _merge_offset_headers(columns, run) if not proven else columns
    if len(columns) < 2:
        return None

    grid: dict[tuple[int, int], list[Segment]] = defaultdict(list)
    spans: dict[tuple[int, int], int] = {}
    for r, row in enumerate(run):
        for segment in row:
            center = (segment.box.x0 + segment.box.x1) / 2
            covered = [
                i for i, (x0, x1) in enumerate(columns)
                if min(x1, segment.box.x1) - max(x0, segment.box.x0) > 0.5 * min(x1 - x0, segment.box.width)
            ]
            if proven and r < (header_rows or 0) and len(covered) < 2:
                # A spanning header is centred over the gap between its columns.
                between = [i for i in range(len(columns) - 1) if columns[i][1] < center < columns[i + 1][0]]
                covered = [between[0], between[0] + 1] if between else covered
            c = covered[0] if covered else min(
                range(len(columns)), key=lambda i: max(columns[i][0] - center, center - columns[i][1], 0)
            )
            grid[(r, c)].append(segment)
            if proven and len(covered) > 1:
                spans[(r, c)] = len(covered)
    if len(grid) / (len(run) * len(columns)) < (0.3 if proven else 0.6):
        return None
    later = [s.text for (r, c), found in grid.items() if c > 0 and r > 0 for s in found]
    if not proven and (not later or sum(bool(re.search(r"\d", t)) or len(t.split()) <= 3 for t in later) / len(later) < 0.7):
        return None
    cells = [
        Cell(
            r, c, cell_text(grid[(r, c)]) if (r, c) in grid else "", col_span=spans.get((r, c), 1),
            box=union(s.box for s in grid[(r, c)]) if (r, c) in grid else None,
        )
        for r in range(len(run)) for c in range(len(columns))
    ]
    scores = [s.confidence for s in segments if s.confidence is not None]
    table = TableRegion(union(s.box for s in segments), cells, len(run), len(columns), header_rows or 0, "aligned", min(scores) if scores else None)
    while not proven and table.header_rows < len(run) - 1 and all(s.bold for s in run[table.header_rows]):
        table.header_rows += 1
    table.header_rows = table.header_rows or infer_header_rows(table)
    return table


def _merge_offset_headers(columns: list[list[float]], run: list[list[Segment]]) -> list[list[float]]:
    """Rejoin a header with its column when their alignments differ.

    A left-aligned "2025" over right-aligned amounts occupies its own strip, but
    the two strips are never both filled in one row, which real columns are.
    """
    def rows_in(column: list[float]) -> set[int]:
        return {r for r, row in enumerate(run) for s in row if s.box.x0 >= column[0] - 1 and s.box.x1 <= column[1] + 1}

    merged: list[list[float]] = []
    for column in columns:
        if merged and not rows_in(merged[-1]) & rows_in(column):
            merged[-1][1] = column[1]
        else:
            merged.append(list(column))
    return merged


# ── Flowing text ────────────────────────────────────────────────────────────


def _flow(items: list[_Item], page: int) -> list[Block]:
    """Lines to paragraphs and lists within a single column."""
    lines = [join_words(row) for row in group_rows([i.segment for i in items if i.segment is not None])]
    pending = [_Item(line.box, segment=line) for line in lines] + [i for i in items if i.block is not None]
    pending.sort(key=lambda i: (i.box.top, i.box.x0))
    right_edge = max((line.box.x1 for line in lines), default=0.0)

    blocks: list[Block] = []
    for item in pending:
        if item.block is not None:
            blocks.append(item.block)
            continue
        line = item.segment
        assert line is not None
        previous = blocks[-1] if blocks else None
        if previous is not None and previous.lines and _continues(previous, line, right_edge):
            previous.lines.append(line)
            previous.box = union([previous.box, line.box])
        else:
            blocks.append(Block("paragraph", line.box, page, [line]))
    return _merge_lists(blocks)


def _marker(text: str) -> bool:
    return bool(_BULLET.match(text) or _NUMBERED.match(text))


def _continues(block: Block, line: Segment, right_edge: float) -> bool:
    last = block.lines[-1]
    size = max(last.size, line.size)
    # OCR sizes come from box heights and wobble with ascenders and descenders.
    tolerance = 0.28 if line.confidence is not None else 0.08
    if abs(last.size - line.size) > tolerance * size or last.bold != line.bold:
        return False
    if line.box.top - last.box.bottom > 0.75 * size or _marker(line.text):
        return False
    if line.box.x0 > last.box.x1 or line.box.x1 < last.box.x0:
        return False
    # A short last line followed by an indented one is a new paragraph.
    ended = last.text.rstrip().endswith((".", "?", "!", ":")) and last.box.x1 < right_edge - 6 * size
    return not (ended and line.box.x0 > block.lines[0].box.x0 + 0.8 * size and not _marker(block.lines[0].text))


def _merge_lists(blocks: list[Block]) -> list[Block]:
    merged: list[Block] = []
    for block in blocks:
        if block.type != "paragraph" or not _marker(block.lines[0].text):
            merged.append(block)
            continue
        ordered = not _BULLET.match(block.lines[0].text)
        previous = merged[-1] if merged else None
        gap = block.box.top - previous.box.bottom if previous else 0.0
        if (
            previous is not None and previous.type == "list" and previous.ordered == ordered
            and gap < 1.6 * block.size and previous.items is not None
            and abs(previous.size - block.size) < 0.28 * block.size and previous.bold == block.bold
        ):
            previous.items.append(join_lines(block.lines))
            previous.lines.extend(block.lines)
            previous.box = union([previous.box, block.box])
        else:
            block.type, block.ordered, block.items = "list", ordered, [join_lines(block.lines)]
            merged.append(block)
    return merged


def join_lines(lines: list[Segment]) -> str:
    """Join wrapped lines, undoing end-of-line hyphenation."""
    text = ""
    for line in lines:
        piece = line.text.strip()
        if text.endswith("-") and len(text) > 1 and text[-2].isalpha() and piece[:1].islower():
            text = text[:-1] + piece
        else:
            text = f"{text} {piece}" if text else piece
    return text


def _finish(block: Block, page: PageContent) -> Block:
    if not block.lines:
        return block
    if block.type == "list":
        block.text = "\n".join(block.items or [])
        return block
    block.text = join_lines(block.lines)
    if _CAPTION.match(block.text) and len(block.text) < 400 and not block.bold:
        block.type = "caption"
    return block


# ── Document-wide typing ────────────────────────────────────────────────────


def classify(blocks: list[Block], heights: dict[int, float]) -> None:
    """Decide headings and footnotes from the document's own type sizes."""
    weights: Counter[float] = Counter()
    for block in blocks:
        for line in block.lines:
            weights[round(line.size * 2) / 2] += len(line.text)
    if not weights:
        return
    body = weights.most_common(1)[0][0]

    headings: list[Block] = []
    for block in blocks:
        if block.type not in ("paragraph", "list") or not block.lines:
            continue
        scanned = block.lines[0].confidence is not None
        # Numbered headings ("2. Payment") look like one-item lists until now.
        if block.type == "list" and (len(block.items or []) > 1 or not block.ordered):
            continue
        short = len(block.text) <= 160 and len(block.lines) <= 3
        larger = block.size >= body * (1.15 if scanned else 1.12) and not (scanned and len(block.text.split()) > 14)
        emphasised = block.bold and block.size >= body * 0.98 and len(block.lines) <= 2
        ends_like_prose = block.text.endswith((".", ",", ";")) and not _SECTION_NUMBER.match(block.text)
        if short and (larger or emphasised) and not ends_like_prose and re.search(r"[^\W\d_]", block.text):
            block.type, block.items, block.ordered = "heading", None, None
            block.text = join_lines(block.lines)
            headings.append(block)
        elif (
            block.type == "paragraph" and block.size <= body * 0.87
            and block.box.top > heights[block.page] * 0.7 and _FOOTNOTE.match(block.text)
        ):
            block.type = "footnote"

    # Group near-equal sizes; the largest group is level 1.
    tiers: list[float] = []
    for size in sorted({b.size for b in headings}, reverse=True):
        scanned = any(b.lines[0].confidence is not None for b in headings if b.size == size)
        if not tiers or size < tiers[-1] * (0.86 if scanned else 0.95):
            tiers.append(size)
    placed: list[tuple[Block, int, int | None]] = []
    for block in headings:
        tier = min(range(len(tiers)), key=lambda i: abs(tiers[i] - block.size))
        number = _SECTION_NUMBER.match(block.text)
        placed.append((block, tier, number.group(1).count(".") if number else None))
    # Size decides first. Where "3.1" and "3.1.2" share one size, numbering
    # separates them, relative to the shallowest number at that size.
    for block, tier, depth in placed:
        shallowest = min((d for _, t, d in placed if t == tier and d is not None), default=0)
        block.level = min(6, tier + 1 + (depth - shallowest if depth is not None else 0))
