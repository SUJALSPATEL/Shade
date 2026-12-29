"""Primitives shared by the engine. All coordinates are PDF points, top-left origin.

Normalisation to 0-1 page coordinates happens once, when blocks are built.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Literal

from ..ir import BoundingBox, ParseWarning


@dataclass(slots=True)
class Box:
    x0: float
    top: float
    x1: float
    bottom: float

    @property
    def width(self) -> float:
        return self.x1 - self.x0

    @property
    def height(self) -> float:
        return self.bottom - self.top

    @property
    def area(self) -> float:
        return max(0.0, self.width) * max(0.0, self.height)

    @property
    def mid_y(self) -> float:
        return (self.top + self.bottom) / 2

    def contains_center(self, other: Box, slack: float = 0.5) -> bool:
        cx = (other.x0 + other.x1) / 2
        return (
            self.x0 - slack <= cx <= self.x1 + slack
            and self.top - slack <= other.mid_y <= self.bottom + slack
        )

    def overlap_area(self, other: Box) -> float:
        width = min(self.x1, other.x1) - max(self.x0, other.x0)
        height = min(self.bottom, other.bottom) - max(self.top, other.top)
        return max(0.0, width) * max(0.0, height)

    def normalised(self, page_width: float, page_height: float) -> BoundingBox:
        def clamp(value: float) -> float:
            return min(1.0, max(0.0, value))

        x0, x1 = clamp(self.x0 / page_width), clamp(self.x1 / page_width)
        y0, y1 = clamp(self.top / page_height), clamp(self.bottom / page_height)
        return BoundingBox(
            x=round(x0, 5), y=round(y0, 5), width=round(x1 - x0, 5), height=round(y1 - y0, 5)
        )


def union(boxes: Iterable[Box]) -> Box:
    items = list(boxes)
    return Box(
        min(b.x0 for b in items),
        min(b.top for b in items),
        max(b.x1 for b in items),
        max(b.bottom for b in items),
    )


@dataclass(slots=True)
class Segment:
    """A run of text on one baseline with no column-sized gap inside it."""

    text: str
    box: Box
    size: float
    bold: bool = False
    italic: bool = False
    #: Set only by OCR. Digital text has no recognition step to be unsure about.
    confidence: float | None = None


@dataclass(slots=True)
class Cell:
    row: int
    col: int
    text: str
    row_span: int = 1
    col_span: int = 1
    box: Box | None = None


@dataclass(slots=True)
class TableRegion:
    box: Box
    cells: list[Cell]
    rows: int
    cols: int
    header_rows: int
    method: Literal["ruled", "aligned"]
    confidence: float | None = None


@dataclass(slots=True)
class FigureRegion:
    box: Box
    kind: Literal["image", "vector"]
    #: Text drawn inside the figure (axis labels and so on).
    text: str = ""


@dataclass(slots=True)
class FormField:
    box: Box
    name: str
    value: str | None
    field_type: Literal["text", "checkbox", "radio", "choice", "signature", "other"]
    checked: bool | None = None
    #: The author's description, when the form provides one.
    label: str | None = None


@dataclass(slots=True)
class Link:
    box: Box
    url: str


@dataclass
class PageContent:
    """Everything recovered from one page, before layout analysis."""

    number: int
    width: float
    height: float
    kind: Literal["digital", "scanned", "empty"]
    segments: list[Segment] = field(default_factory=list)
    tables: list[TableRegion] = field(default_factory=list)
    figures: list[FigureRegion] = field(default_factory=list)
    form_fields: list[FormField] = field(default_factory=list)
    links: list[Link] = field(default_factory=list)
    vertical: list[Segment] = field(default_factory=list)
    #: Horizontal rules that bracket a table drawn without vertical lines.
    rule_groups: list[list[Box]] = field(default_factory=list)
    warnings: list[ParseWarning] = field(default_factory=list)
