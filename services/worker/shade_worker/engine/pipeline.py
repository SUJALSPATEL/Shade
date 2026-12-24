"""PDF bytes to a parsed document, one page at a time.

Not thread-safe: PDFium keeps global state, so a process may parse only one
document at a time. The worker gets its concurrency from processes.
"""

from __future__ import annotations

import io
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import Any

from ..ir import DocumentChunk, PageInfo, Section
from . import layout, native, ocr
from .geometry import PageContent, union
from .render import render
from .structure import build_chunks, build_sections, locate_sections

ENGINE_NAME = "shade-layout"
ENGINE_VERSION = "1.0.1"

PREVIEW_DPI = 110
FIGURE_DPI = 200
_DOCUMENT_TITLE_NOISE = re.compile(r"^(?:untitled|microsoft word|document\d*|\(anonymous\))|\.(?:docx?|pdf|indd|xlsx?)$", re.I)


class DocumentError(Exception):
    """The document cannot be processed, for a reason worth telling the user."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(slots=True)
class Asset:
    name: str
    data: bytes
    mime_type: str
    page_number: int
    width: int
    height: int
    kind: str  # "figure" | "page"
    caption: str | None = None


@dataclass
class ParsedDocument:
    pages: list[PageInfo]
    chunks: list[DocumentChunk]
    sections: list[Section]
    markdown: str
    title: str | None
    author: str | None
    summary: str | None
    assets: list[Asset] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


#: ``progress(phase, done, total)``. Also the point where a job can be stopped.
Progress = Callable[[str, int, int], None]


def open_document(data: bytes, *, max_pages: int) -> Any:
    import pypdfium2 as pdfium

    if b"%PDF-" not in data[:1024]:
        raise DocumentError("UNSUPPORTED_FORMAT", "This file is not a PDF.")
    try:
        document = pdfium.PdfDocument(data)
        count = len(document)
    except pdfium.PdfiumError as exc:
        if "password" in str(exc).lower():
            raise DocumentError("ENCRYPTED_DOCUMENT", "This PDF is password-protected. Remove the password and upload it again.") from exc
        raise DocumentError("CORRUPT_DOCUMENT", "This PDF is damaged and could not be opened.") from exc
    if count == 0:
        raise DocumentError("CORRUPT_DOCUMENT", "This PDF has no pages.")
    if count > max_pages:
        document.close()
        raise DocumentError("PAGE_LIMIT_EXCEEDED", f"This PDF has {count} pages; the limit is {max_pages}.")
    return document


def parse_pdf(
    data: bytes,
    *,
    max_pages: int = 1000,
    extract_images: bool = True,
    keep_furniture: bool = False,
    previews: bool = True,
    ocr_enabled: bool = True,
    progress: Progress = lambda phase, done, total: None,
    sink: Callable[[Asset], None] | None = None,
) -> ParsedDocument:
    """Parse ``data``. Assets go to ``sink`` as they are made, so page images
    are never all in memory; without one they are collected on the result."""
    collected: list[Asset] = []
    deliver = sink or collected.append
    pdfium_document = open_document(data, max_pages=max_pages)
    warnings: list[str] = []
    try:
        contents: list[PageContent] = []
        infos: list[PageInfo] = []
        total = len(pdfium_document)
        for content, pdfium_page in _read_pages(data, pdfium_document, warnings, ocr_enabled):
            contents.append(content)
            info = PageInfo(page_number=content.number, width=round(content.width, 2), height=round(content.height, 2), kind=content.kind)
            if previews:
                asset = _render(pdfium_page, None, content, PREVIEW_DPI, f"page-{content.number:04d}.webp", "page")
                info.image = asset.name
                deliver(asset)
            infos.append(info)
            progress("read", content.number, total)
        metadata = pdfium_document.get_metadata_dict()

        furniture = layout.split_furniture(contents)
        blocks: list[layout.Block] = []
        for content in contents:
            around = furniture[content.number]
            blocks.extend(b for b in around if b.box.mid_y < content.height / 2)
            blocks.extend(layout.layout_page(content))
            blocks.extend(b for b in around if b.box.mid_y >= content.height / 2)
        layout.classify(blocks, {c.number: c.height for c in contents})
        progress("layout", total, total)

        chunks = build_chunks(blocks, {c.number: c for c in contents})
        if extract_images:
            _export_figures(blocks, chunks, contents, pdfium_document, deliver)
        progress("figures", total, total)
    finally:
        pdfium_document.close()

    sections = build_sections(chunks)
    markdown = render(chunks, "standard", keep_furniture=keep_furniture)
    locate_sections(sections, chunks)
    progress("structure", total, total)

    if not any(c.text.strip() for c in chunks):
        if any(p.kind == "scanned" for p in infos) and not ocr_enabled:
            raise DocumentError("NO_TEXT_LAYER", "This PDF is a scan and OCR is disabled on this worker.")
        warnings.append("No text was found in this document.")
    return ParsedDocument(
        pages=infos, chunks=chunks, sections=sections, markdown=markdown,
        title=_title(metadata, chunks), author=(metadata.get("Author") or "").strip()[:500] or None,
        summary=_summary(chunks), assets=collected, warnings=warnings,
    )


def _read_pages(data: bytes, pdfium_document: Any, warnings: list[str], ocr_enabled: bool) -> Iterator[tuple[PageContent, Any]]:
    import pdfplumber

    with pdfplumber.open(io.BytesIO(data)) as plumber:
        for index in range(len(pdfium_document)):
            pdfium_page = pdfium_document[index]
            try:
                try:
                    page = plumber.pages[index]
                    content = _read_page(index + 1, page, pdfium_page, ocr_enabled)
                    page.close()
                except DocumentError:
                    raise
                except Exception as exc:  # noqa: BLE001 - one malformed page must not lose the rest
                    width, height = pdfium_page.get_size()
                    content = PageContent(index + 1, width, height, "empty")
                    if ocr_enabled:
                        content.segments = ocr.recognise(pdfium_page, width, height)
                        content.kind = "scanned" if content.segments else "empty"
                    warnings.append(f"Page {index + 1} could not be read directly ({type(exc).__name__}); OCR was used instead.")
                yield content, pdfium_page
            finally:
                pdfium_page.close()


def _read_page(number: int, page: Any, pdfium_page: Any, ocr_enabled: bool) -> PageContent:
    x0, top, x1, bottom = page.bbox
    origin, width, height = (x0, top), x1 - x0, bottom - top
    glyphs = "".join(c["text"] for c in page.chars)
    visible = len(glyphs.strip())
    coverage = max(
        (max(0, min(i["x1"], x1) - max(i["x0"], x0)) * max(0, min(i["bottom"], bottom) - max(i["top"], top)) for i in page.images),
        default=0,
    ) / (width * height)
    unmapped = glyphs.count("\ufffd") + 6 * glyphs.count("(cid:")
    unreadable = visible > 0 and unmapped / visible > 0.2
    drawn = len(page.curves) > 200  # text converted to outlines
    form_fields, links = native.extract_annotations(page, origin)

    if unreadable or (visible < 20 and (coverage > 0.4 or drawn)):
        segments = ocr.recognise(pdfium_page, width, height) if ocr_enabled else []
        return PageContent(number, width, height, "scanned", segments, form_fields=form_fields)
    words = native.extract_words(page, origin)
    tables = native.extract_ruled_tables(page, words, origin) if page.rects or page.lines or page.curves else []
    figures = native.extract_figures(page, tables, origin, width, height)
    vertical = native.extract_vertical_text(page, origin)
    for table in tables:
        for cell in table.cells:
            inside = [v.text for v in vertical if cell.box and cell.box.contains_center(v.box)]
            cell.text = " ".join([cell.text, *inside]).strip()
    vertical = [v for v in vertical if not any(t.box.contains_center(v.box) for t in tables)]
    rules = native.extract_rule_groups(page, tables, origin)
    outside = [w for w in words if not any(t.box.contains_center(w.box) for t in tables)]
    # Typeset tables pack columns closer than prose ever leaves a gap.
    frames = [union(group) for group in rules]
    framed = [w for w in outside if any(f.contains_center(w.box) for f in frames)]
    chosen = {id(w) for w in framed}
    segments = native.words_to_segments([w for w in outside if id(w) not in chosen])
    segments += native.words_to_segments(framed, gap_em=0.6) if framed else []
    kind = "digital" if words or tables or figures or form_fields or vertical else "empty"
    return PageContent(number, width, height, kind, segments, tables, figures, form_fields, links, vertical, rules)


def _render(pdfium_page: Any, box: Any, content: PageContent, dpi: int, name: str, kind: str, caption: str | None = None) -> Asset:
    scale = min(dpi / 72, 2400 / max(content.width, content.height))
    bitmap = pdfium_page.render(scale=scale)
    try:
        image = bitmap.to_pil().convert("RGB")
    finally:
        bitmap.close()
    if box is not None:
        image = image.crop((int(box.x0 * scale), int(box.top * scale), int(box.x1 * scale) + 1, int(box.bottom * scale) + 1))
    out = io.BytesIO()
    if kind == "page":
        image.save(out, "WEBP", quality=72, method=2)
        mime = "image/webp"
    else:
        image.save(out, "PNG")
        mime = "image/png"
    return Asset(name, out.getvalue(), mime, content.number, image.width, image.height, kind, caption)


def _export_figures(
    blocks: list[layout.Block], chunks: list[DocumentChunk], contents: list[PageContent],
    document: Any, deliver: Callable[[Asset], None],
) -> None:
    by_number = {c.number: c for c in contents}
    for index, (block, chunk) in enumerate(zip(blocks, chunks)):
        if block.figure is None:
            continue
        neighbours = [c for c in chunks[max(0, index - 1) : index + 2] if c.type == "caption"]
        caption = neighbours[-1].text if neighbours else None
        page = document[block.page - 1]
        try:
            asset = _render(page, block.box, by_number[block.page], FIGURE_DPI, f"fig-{chunk.chunk_id}.png", "figure", caption)
        finally:
            page.close()
        chunk.asset = asset.name
        deliver(asset)


def _title(metadata: dict[str, str], chunks: list[DocumentChunk]) -> str | None:
    headings = [c for c in chunks if c.type == "heading" and c.page_number <= 2]
    if headings:
        return min(headings, key=lambda c: (c.heading_level or 9, c.reading_order)).text[:500]
    title = (metadata.get("Title") or "").strip()
    return title[:500] if title and not _DOCUMENT_TITLE_NOISE.search(title) else None


def _summary(chunks: list[DocumentChunk]) -> str | None:
    """The first real paragraph, quoted. Nothing here is generated."""
    for chunk in chunks:
        if chunk.type == "paragraph" and len(chunk.text) >= 60:
            text = chunk.text
            return text if len(text) <= 280 else text[:280].rsplit(" ", 1)[0] + "\u2026"
    return None
