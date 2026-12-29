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

from pdfminer.pdfinterp import PDFPageInterpreter
from pdfplumber.page import PDFPageAggregatorWithMarkedContent

from ..ir import DocumentChunk, PageInfo, ParseWarning, Section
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
    warnings: list[ParseWarning] = field(default_factory=list)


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
    max_scanned_pages: int = 50,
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
    try:
        scanned_pages = _count_scanned_pages(data)
    except Exception:
        pdfium_document.close()
        raise
    if scanned_pages > max_scanned_pages:
        pdfium_document.close()
        raise DocumentError(
            "SCANNED_PAGE_LIMIT_EXCEEDED",
            f"This PDF has {scanned_pages} scanned pages; the limit is {max_scanned_pages}. Reduce the scan or ask an administrator to raise MAX_SCANNED_PAGES.",
        )
    warnings: list[ParseWarning] = []
    try:
        contents: list[PageContent] = []
        infos: list[PageInfo] = []
        total = len(pdfium_document)
        for content, pdfium_page in _read_pages(data, pdfium_document, warnings, ocr_enabled):
            contents.append(content)
            warnings.extend(content.warnings)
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
        if not any(w.code == "OCR_DISABLED_SCANNED_PAGE" for w in warnings):
            warnings.append(ParseWarning(code="NO_EXTRACTABLE_TEXT", message="No text was found in this document."))
    return ParsedDocument(
        pages=infos, chunks=chunks, sections=sections, markdown=markdown,
        title=_title(metadata, chunks), author=(metadata.get("Author") or "").strip()[:500] or None,
        summary=_summary(chunks), assets=collected, warnings=warnings,
    )


def _read_pages(data: bytes, pdfium_document: Any, warnings: list[ParseWarning], ocr_enabled: bool) -> Iterator[tuple[PageContent, Any]]:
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
                    if content.segments:
                        message = f"Page {index + 1} could not be read directly ({type(exc).__name__}); OCR recovered text instead."
                        code = "PAGE_READ_FALLBACK"
                    elif ocr_enabled:
                        message = f"Page {index + 1} could not be read directly ({type(exc).__name__}); OCR found no text, so content may be missing."
                        code = "PAGE_TEXT_MAY_BE_MISSING"
                    else:
                        message = f"Page {index + 1} could not be read directly ({type(exc).__name__}); OCR is disabled, so content was skipped."
                        code = "OCR_DISABLED_PAGE_SKIPPED"
                    warnings.append(ParseWarning(code=code, message=message, page_number=index + 1))
                yield content, pdfium_page
            finally:
                pdfium_page.close()


def _read_page(number: int, page: Any, pdfium_page: Any, ocr_enabled: bool) -> PageContent:
    _record_text_modes(page)
    suspicious = _text_visibility_warnings(page, number)
    page.__dict__.pop("_shade_text_modes", None)  # the glyphs need not outlive the check
    # pdfplumber defaults to the MediaBox. Crop before reading glyphs so text
    # outside the visible page cannot enter outputs or evidence coordinates.
    if getattr(page, "cropbox", None) is not None:
        page = page.crop(_visible_box(page), strict=False)
    x0, top, x1, bottom = page.bbox
    origin, width, height = (x0, top), x1 - x0, bottom - top
    glyphs = "".join(c["text"] for c in page.chars)
    visible = len(glyphs.strip())
    coverage = _coverage(
        ((i["x0"], i["top"], i["x1"], i["bottom"]) for i in page.images),
        (x0, top, x1, bottom),
    )
    text_coverage = _coverage(
        ((c["x0"], c["top"], c["x1"], c["bottom"]) for c in page.chars if c.get("text", "").strip()),
        (x0, top, x1, bottom),
    )
    unmapped = glyphs.count("\ufffd") + 6 * glyphs.count("(cid:")
    unreadable = visible > 0 and unmapped / visible > 0.2
    drawn = len(page.curves) > 200  # text converted to outlines
    form_fields, links = native.extract_annotations(page, origin)

    image_scan = coverage > 0.4 and text_coverage < 0.1
    if unreadable or image_scan or (visible < 20 and drawn):
        recognized = ocr.recognise(pdfium_page, width, height) if ocr_enabled else []
        digital = native.words_to_segments(native.extract_words(page, origin)) if image_scan and visible else []
        segments = [
            line for line in recognized
            if not any(line.box.overlap_area(word.box) >= 0.5 * min(line.box.area, word.box.area) for word in digital)
        ] + digital
        warning = suspicious + ([] if ocr_enabled else [
            ParseWarning(code="OCR_DISABLED_SCANNED_PAGE", message=f"Page {number} contains scanned content that was skipped because OCR is disabled.", page_number=number)
        ])
        return PageContent(number, width, height, "scanned", segments, form_fields=form_fields, warnings=warning)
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
    return PageContent(number, width, height, kind, segments, tables, figures, form_fields, links, vertical, rules, suspicious)


def _text_visibility_warnings(page: Any, number: int) -> list[ParseWarning]:
    """Flag text a reader of the page would not see. Nothing is removed here.

    Each warning carries only the affected text, so one stray white character
    does not cast doubt on the rest of its page.
    """
    x0, top, x1, bottom = _visible_box(page)
    chars = list(enumerate(page.chars))
    outside = [
        (at, char) for at, char in chars
        if char["x0"] < x0 - 1 or char["x1"] > x1 + 1 or char["top"] < top - 1 or char["bottom"] > bottom + 1
    ]
    hidden = _invisible_glyphs(page)
    invisible = list(enumerate(hidden)) + [(at, char) for at, char in chars if char.get("render_mode") == 3]
    positions = {_glyph_key(char) for _, char in invisible}
    pale = [
        (at, char) for at, char in chars
        if _is_near_white(char) and _glyph_key(char) not in positions and not _on_dark_fill(page, char)
    ]
    found = (
        ("OFF_PAGE_TEXT", outside, "text characters outside the visible page; they are left out of the output."),
        ("INVISIBLE_TEXT", invisible, "characters drawn with invisible PDF text rendering; review values taken from them."),
        ("LOW_CONTRAST_TEXT", pale, "near-white characters with no dark fill behind them; review values taken from them."),
    )
    warnings: list[ParseWarning] = []
    for code, glyphs, message in found:
        inked = [char for _, char in glyphs if char.get("text", "").strip()]
        if inked:
            warnings.append(ParseWarning(
                code=code, message=f"Page {number} contains {len(inked)} {message}", page_number=number,
                source_text=_runs(glyphs),
                source_bounds=(
                    min(c["x0"] for c in inked), min(c["top"] for c in inked),
                    max(c["x1"] for c in inked), max(c["bottom"] for c in inked),
                ),
            ))
    return warnings


def _visible_box(page: Any) -> tuple[float, float, float, float]:
    """The CropBox clipped to the MediaBox, which is what viewers show."""
    media, crop = page.bbox, getattr(page, "cropbox", None) or page.bbox
    box = max(media[0], crop[0]), max(media[1], crop[1]), min(media[2], crop[2]), min(media[3], crop[3])
    return box if box[0] < box[2] and box[1] < box[3] else tuple(media)


def _runs(glyphs: list[tuple[int, Any]]) -> str:
    """Affected text in drawing order, one line per unbroken run."""
    text, previous = "", None
    for at, char in glyphs:
        text += ("\n" if previous is not None and at != previous + 1 else "") + char.get("text", "")
        previous = at
    return text.strip()


def _glyph_key(char: Any) -> tuple[str, float, float]:
    return char.get("text", ""), round(char["x0"], 2), round(char["top"], 2)


def _is_near_white(item: Any) -> bool:
    color, space = item.get("non_stroking_color"), str(item.get("ncs") or "")
    # One component of these is an amount of ink or an index, not lightness.
    if any(name in space for name in ("Separation", "DeviceN", "Indexed", "Pattern", "Lab")):
        return False
    if not isinstance(color, (tuple, list)) or not all(isinstance(value, (int, float)) for value in color):
        return False
    if len(color) == 4:  # CMYK: no ink is white
        return all(value <= 0.02 for value in color)
    return len(color) in (1, 3) and all(value >= 0.98 for value in color)


def _on_dark_fill(page: Any, char: Any) -> bool:
    """Whether the topmost filled shape behind ``char`` is something white shows on."""
    x, y = (char["x0"] + char["x1"]) / 2, (char["top"] + char["bottom"]) / 2
    shapes = [*getattr(page, "rects", []), *getattr(page, "curves", [])]
    behind = [s for s in shapes if s.get("fill") and s["x0"] <= x <= s["x1"] and s["top"] <= y <= s["bottom"]]
    return bool(behind) and not _is_near_white(behind[-1])


class _TextModeDevice(PDFPageAggregatorWithMarkedContent):
    """pdfplumber's own device, also noting which glyphs use render mode 3."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.hidden: list[Any] = []
        self._hiding = False

    def render_string(self, textstate: Any, *args: Any) -> None:
        self._hiding = textstate.render == 3
        super().render_string(textstate, *args)

    def render_char(self, *args: Any, **kwargs: Any) -> float:
        advance = super().render_char(*args, **kwargs)
        if self._hiding and self.cur_item._objs:
            self.hidden.append(self.cur_item._objs[-1])
        return advance


def _invisible_glyphs(page: Any) -> list[Any]:
    """Glyphs drawn invisibly, inside form XObjects and saved states included."""
    device = getattr(page, "_shade_text_modes", None)
    return [page.process_object(glyph) for glyph in device.hidden] if device else []


def _record_text_modes(page: Any) -> None:
    """Lay the page out once, as ``Page.layout`` would, keeping render modes."""
    if hasattr(page, "_layout") or not hasattr(page, "page_obj"):
        return
    device = _TextModeDevice(page.pdf.rsrcmgr, pageno=page.page_number, laparams=page.pdf.laparams)
    try:
        PDFPageInterpreter(page.pdf.rsrcmgr, device).process_page(page.page_obj)
    except Exception:  # noqa: BLE001 - pdfplumber lays the page out itself and reports the damage its own way
        return
    page._layout, page._shade_text_modes = device.get_result(), device


def _count_scanned_pages(data: bytes) -> int:
    """Preflight page geometry before any OCR model is loaded or invoked."""
    import pdfplumber

    scanned = 0
    with pdfplumber.open(io.BytesIO(data)) as document:
        for source in document.pages:
            page = source.crop(source.cropbox, strict=False) if getattr(source, "cropbox", None) else source
            x0, top, x1, bottom = page.bbox
            glyphs = "".join(char["text"] for char in page.chars)
            visible = len(glyphs.strip())
            coverage = _coverage(
                ((image["x0"], image["top"], image["x1"], image["bottom"]) for image in page.images),
                (x0, top, x1, bottom),
            )
            text_coverage = _coverage(
                ((char["x0"], char["top"], char["x1"], char["bottom"]) for char in page.chars if char["text"].strip()),
                (x0, top, x1, bottom),
            )
            unmapped = glyphs.count("\ufffd") + 6 * glyphs.count("(cid:")
            unreadable = visible > 0 and unmapped / visible > 0.2
            if unreadable or (coverage > 0.4 and text_coverage < 0.1) or (visible < 20 and len(page.curves) > 200):
                scanned += 1
    return scanned


def _coverage(rectangles: Any, bounds: tuple[float, float, float, float]) -> float:
    """Exact union coverage of clipped rectangles, so image strips add up."""
    bx0, by0, bx1, by1 = bounds
    clipped = []
    for x0, y0, x1, y1 in rectangles:
        rect = (max(x0, bx0), max(y0, by0), min(x1, bx1), min(y1, by1))
        if rect[2] > rect[0] and rect[3] > rect[1]:
            clipped.append(rect)
    if not clipped:
        return 0.0
    xs = sorted({edge for rect in clipped for edge in (rect[0], rect[2])})
    area = 0.0
    for left, right in zip(xs, xs[1:]):
        spans = sorted((rect[1], rect[3]) for rect in clipped if rect[0] < right and rect[2] > left)
        if not spans:
            continue
        top, bottom = spans[0]
        covered = 0.0
        for start, end in spans[1:]:
            if start > bottom:
                covered += bottom - top
                top, bottom = start, end
            else:
                bottom = max(bottom, end)
        covered += bottom - top
        area += (right - left) * covered
    return area / max((bx1 - bx0) * (by1 - by0), 1)


def _render(pdfium_page: Any, box: Any, content: PageContent, dpi: int, name: str, kind: str, caption: str | None = None) -> Asset:
    scale = min(dpi / 72, 2400 / max(content.width, content.height))
    bitmap = pdfium_page.render(scale=scale, crop=_render_crop(pdfium_page))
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


def _render_crop(pdfium_page: Any) -> tuple[float, float, float, float]:
    """Crop PDFium's bitmap to the page CropBox (render crop order is L,B,R,T)."""
    media = pdfium_page.get_mediabox()
    crop = pdfium_page.get_cropbox()
    return (
        max(0.0, crop[0] - media[0]), max(0.0, crop[1] - media[1]),
        max(0.0, media[2] - crop[2]), max(0.0, media[3] - crop[3]),
    )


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
