"""The canonical document representation.

One structure, built once by the engine. The Markdown profiles, the chunk list,
the page overlay, extraction evidence and retrieval are all derived from it, so
they cannot disagree about what the document says or where it says it.

Mirrored by ``packages/shared/src/document.ts``. Conventions:

* ``bounding_box`` is normalised to the page (0-1, top-left origin), so a
  consumer never needs the page size or a DPI to place it.
* ``confidence`` is null unless an engine measured it. Text read from a digital
  PDF has no recognition confidence, and a made-up number is worse than none.
* ``markdown_start``/``markdown_end`` are Unicode code-point offsets into the
  *standard* Markdown profile, null for blocks that profile leaves out.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict

SCHEMA_VERSION = 2

ChunkType = Literal[
    "heading", "paragraph", "list", "table", "figure", "caption", "footnote",
    "form_field", "header", "footer", "page_number",
]

#: Repeated page decoration, kept in the IR but left out of most outputs.
FURNITURE_TYPES = frozenset({"header", "footer", "page_number"})


class IRModel(BaseModel):
    model_config = ConfigDict(extra="ignore")


class ParseWarning(IRModel):
    """A result warning with a stable code and optional page location."""

    code: str
    message: str
    page_number: int | None = None
    source_text: str | None = None
    source_bounds: tuple[float, float, float, float] | None = None


class BoundingBox(IRModel):
    x: float
    y: float
    width: float
    height: float


class TextLine(IRModel):
    text: str
    bounding_box: BoundingBox
    confidence: float | None = None


class TableCell(IRModel):
    row: int
    col: int
    row_span: int = 1
    col_span: int = 1
    text: str
    bounding_box: BoundingBox | None = None


class TableData(IRModel):
    rows: int
    cols: int
    header_rows: int
    #: ``ruled`` cells come from drawn lines; ``aligned`` ones are inferred from
    #: text alignment and deserve more scepticism.
    method: Literal["ruled", "aligned"]
    cells: list[TableCell]


class FormFieldData(IRModel):
    name: str
    #: The form author's description of the field, when there is one.
    label: str | None = None
    value: str | None
    field_type: str
    checked: bool | None = None


class LinkData(IRModel):
    text: str
    url: str


class DocumentChunk(IRModel):
    """One block of the document, in reading order."""

    chunk_id: str
    type: ChunkType
    text: str
    page_number: int
    bounding_box: BoundingBox
    reading_order: int
    #: The heading this block sits under, or null before the first heading.
    parent_id: str | None = None
    confidence: float | None = None
    heading_level: int | None = None
    #: Tables continued across pages share a group.
    group_id: str | None = None
    #: Rows at the top of a continued table that repeat the first part's header.
    repeated_header_rows: int = 0
    lines: list[TextLine] = []
    items: list[str] | None = None
    ordered: bool | None = None
    table: TableData | None = None
    form: FormFieldData | None = None
    links: list[LinkData] | None = None
    #: Asset filename for figures.
    asset: str | None = None
    markdown_start: int | None = None
    markdown_end: int | None = None


class PageInfo(IRModel):
    page_number: int
    width: float
    height: float
    kind: Literal["digital", "scanned", "empty"]
    #: Asset name of the rendered preview, when previews are enabled.
    image: str | None = None


class Section(IRModel):
    section_id: str
    title: str
    level: int
    parent_id: str | None = None
    page_start: int
    page_end: int
    chunk_ids: list[str]
    markdown_start: int | None = None
    markdown_end: int | None = None
