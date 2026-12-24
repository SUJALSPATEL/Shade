"""Blocks to IR: stable ids, sections, and tables that span pages."""

from __future__ import annotations

from ..ir import (
    FURNITURE_TYPES,
    DocumentChunk,
    FormFieldData,
    LinkData,
    Section,
    TableCell,
    TableData,
    TextLine,
)
from .geometry import Link, PageContent, TableRegion
from .layout import Block


def build_chunks(blocks: list[Block], pages: dict[int, PageContent]) -> list[DocumentChunk]:
    chunks: list[DocumentChunk] = []
    per_page: dict[int, int] = {}
    stack: list[tuple[int, str]] = []
    for order, block in enumerate(blocks):
        page = pages[block.page]
        per_page[block.page] = per_page.get(block.page, 0) + 1
        # Page-scoped ids: an edit on page 9 does not renumber page 2.
        chunk_id = f"p{block.page}_b{per_page[block.page]:03d}"
        parent = None
        if block.type == "heading" and block.level:
            while stack and stack[-1][0] >= block.level:
                stack.pop()
            parent = stack[-1][1] if stack else None
            stack.append((block.level, chunk_id))
        elif block.type not in FURNITURE_TYPES:
            parent = stack[-1][1] if stack else None

        scores = [s.confidence for s in block.lines if s.confidence is not None]
        if block.table is not None and block.table.confidence is not None:
            scores.append(block.table.confidence)
        chunks.append(
            DocumentChunk(
                chunk_id=chunk_id,
                type=block.type,
                text=block.text,
                page_number=block.page,
                bounding_box=block.box.normalised(page.width, page.height),
                reading_order=order,
                parent_id=parent,
                # The weakest line, not the mean: one misread line is what matters.
                confidence=min(scores) if scores else None,
                heading_level=block.level,
                lines=[
                    TextLine(
                        text=line.text,
                        bounding_box=line.box.normalised(page.width, page.height),
                        confidence=line.confidence,
                    )
                    for line in block.lines
                ],
                items=block.items,
                ordered=block.ordered,
                table=_table(block.table, page) if block.table else None,
                form=FormFieldData(
                    name=block.form.name, label=block.form.label, value=block.form.value,
                    field_type=block.form.field_type, checked=block.form.checked,
                ) if block.form else None,
                links=_links(block, page.links) or None,
            )
        )
    _link_continued_tables(chunks)
    return chunks


def _table(table: TableRegion, page: PageContent) -> TableData:
    return TableData(
        rows=table.rows, cols=table.cols, header_rows=table.header_rows, method=table.method,
        cells=[
            TableCell(
                row=c.row, col=c.col, row_span=c.row_span, col_span=c.col_span, text=c.text,
                bounding_box=c.box.normalised(page.width, page.height) if c.box else None,
            )
            for c in table.cells
        ],
    )


def _links(block: Block, links: list[Link]) -> list[LinkData]:
    found = []
    for link in links:
        for line in block.lines:
            if line.box.contains_center(link.box, 1):
                # Approximate the anchor by its share of the line's width.
                share = len(line.text) / max(line.box.width, 1)
                start = int((link.box.x0 - line.box.x0) * share)
                end = int((link.box.x1 - line.box.x0) * share)
                words, position = [], 0
                for word in line.text.split(" "):
                    if min(end, position + len(word)) - max(start, position) > len(word) / 2:
                        words.append(word)
                    position += len(word) + 1
                found.append(LinkData(text=" ".join(words).strip(".,;"), url=link.url))
                break
    return found


def _row_text(table: TableData, row: int) -> list[str]:
    return [c.text for c in table.cells if c.row == row]


def _link_continued_tables(chunks: list[DocumentChunk]) -> None:
    content = [c for c in chunks if c.type not in FURNITURE_TYPES]
    for previous, current in zip(content, content[1:]):
        a, b = previous.table, current.table
        if a is None or b is None or current.page_number != previous.page_number + 1 or a.cols != b.cols:
            continue
        left, right = previous.bounding_box, current.bounding_box
        if abs(left.x - right.x) > 0.02 or abs(left.width - right.width) > 0.04:
            continue
        previous.group_id = previous.group_id or f"table_{previous.chunk_id}"
        current.group_id = previous.group_id
        first = next(c for c in content if c.group_id == current.group_id)
        assert first.table is not None
        header = first.table.header_rows
        if header and all(_row_text(first.table, r) == _row_text(b, r) for r in range(min(header, b.rows))):
            current.repeated_header_rows = header
        else:
            # Without a repeated header this page starts mid-table; its first
            # row is data even if it happened to look like a header.
            b.header_rows = 0


def build_sections(chunks: list[DocumentChunk]) -> list[Section]:
    sections: list[Section] = []
    by_heading: dict[str, Section] = {}
    for chunk in chunks:
        if chunk.type in FURNITURE_TYPES:
            continue
        if chunk.type == "heading":
            parent = by_heading.get(chunk.parent_id or "")
            section = Section(
                section_id=f"sec_{chunk.chunk_id}", title=chunk.text, level=chunk.heading_level or 1,
                parent_id=parent.section_id if parent else None,
                page_start=chunk.page_number, page_end=chunk.page_number, chunk_ids=[chunk.chunk_id],
            )
            sections.append(section)
            by_heading[chunk.chunk_id] = section
        elif chunk.parent_id in by_heading:
            by_heading[chunk.parent_id].chunk_ids.append(chunk.chunk_id)
        # A section ends where its last descendant does.
        owner = by_heading.get(chunk.chunk_id if chunk.type == "heading" else chunk.parent_id or "")
        by_id = {s.section_id: s for s in sections} if owner else {}
        while owner is not None:
            owner.page_end = max(owner.page_end, chunk.page_number)
            owner = by_id.get(owner.parent_id or "")
    return sections


def locate_sections(sections: list[Section], chunks: list[DocumentChunk]) -> None:
    """Fill section Markdown ranges once the chunks have theirs."""
    by_id = {c.chunk_id: c for c in chunks}
    children: dict[str, list[Section]] = {}
    for section in sections:
        if section.parent_id:
            children.setdefault(section.parent_id, []).append(section)
    for section in reversed(sections):
        own = [by_id[i] for i in section.chunk_ids]
        starts = [c.markdown_start for c in own if c.markdown_start is not None]
        ends = [c.markdown_end for c in own if c.markdown_end is not None]
        ends += [s.markdown_end for s in children.get(section.section_id, []) if s.markdown_end is not None]
        section.markdown_start = min(starts, default=None)
        section.markdown_end = max(ends, default=None)
