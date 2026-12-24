"""Synthetic corpus with exact ground truth.

Every document is drawn by code that also records what it drew: block types,
text, page, heading level, position and table cells, in reading order. That
makes scoring exact rather than approximate, keeps third-party content and
binaries out of the repository, and lets the same documents serve as regression
fixtures for the test suite.

The limitation is equally important: synthetic documents are cleaner than real
ones. A score here is a floor that must not regress, not a claim about
arbitrary documents in the wild.
"""

from __future__ import annotations

import io
import random
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Callable

from reportlab.lib.colors import HexColor, black, white
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader, simpleSplit
from reportlab.pdfgen.canvas import Canvas

WIDTH, HEIGHT = A4
MARGIN = 64.0

LOREM = (
    "The committee reviewed the annual submission and agreed that the revised "
    "controls were operating as designed throughout the period",
    "Management attributes the improvement to stronger demand in the northern "
    "region together with disciplined spending on contractors",
    "Independent testing covered forty two sampled transactions and identified "
    "no exceptions that would require additional disclosure",
    "The remaining programme budget will be released once the second milestone "
    "has been accepted by the steering group in writing",
    "Participants who completed the training reported greater confidence when "
    "handling escalations from external suppliers",
    "A follow up assessment is scheduled for the autumn and its findings will "
    "be shared with every regional office before publication",
)


@dataclass
class Expected:
    """One ground-truth block. ``box`` is normalised (x, y, w, h), top-left."""

    type: str
    text: str
    page: int
    level: int | None = None
    box: tuple[float, float, float, float] | None = None


@dataclass
class Sample:
    name: str
    pdf: bytes
    pages: int
    blocks: list[Expected]
    #: Each table as a dense grid of strings; spanned cells hold "" .
    tables: list[list[list[str]]] = field(default_factory=list)
    #: Text that must not reach standard Markdown (running headers, folios).
    furniture: list[str] = field(default_factory=list)
    scanned_pages: list[int] = field(default_factory=list)
    form_fields: dict[str, str] = field(default_factory=dict)


class Builder:
    """Draws on a canvas and records ground truth as it goes."""

    def __init__(self) -> None:
        self.buffer = io.BytesIO()
        self.canvas = Canvas(self.buffer, pagesize=A4, invariant=1)
        self.page = 1
        self.y = HEIGHT - MARGIN
        self.blocks: list[Expected] = []
        self.tables: list[list[list[str]]] = []

    def new_page(self) -> None:
        self.canvas.showPage()
        self.page += 1
        self.y = HEIGHT - MARGIN

    def text(
        self,
        kind: str,
        text: str,
        *,
        size: float = 10,
        font: str = "Helvetica",
        x: float = MARGIN,
        width: float = WIDTH - 2 * MARGIN,
        level: int | None = None,
        gap: float = 10,
        prefix: str = "",
        record: bool = True,
    ) -> None:
        indent = 14 if prefix else 0
        lines = simpleSplit(text, font, size, width - indent)
        leading = size * 1.3
        top = self.y
        self.canvas.setFont(font, size)
        for index, line in enumerate(lines):
            baseline = self.y - size
            if prefix and index == 0:
                self.canvas.drawString(x, baseline, prefix)
            self.canvas.drawString(x + indent, baseline, line)
            self.y -= leading
        if record:
            self.blocks.append(
                Expected(
                    kind,
                    f"{prefix} {text}".strip() if prefix else text,
                    self.page,
                    level,
                    (x / WIDTH, (HEIGHT - top) / HEIGHT, width / WIDTH, (top - self.y) / HEIGHT),
                )
            )
        self.y -= gap

    def heading(self, text: str, level: int, **kwargs: object) -> None:
        size = {1: 20, 2: 14, 3: 11.5}[level]
        self.y -= 6
        self.text("heading", text, size=size, font="Helvetica-Bold", level=level, gap=8, **kwargs)  # type: ignore[arg-type]

    def para(self, text: str, **kwargs: object) -> None:
        self.text("paragraph", text, **kwargs)  # type: ignore[arg-type]

    def table(
        self,
        rows: list[list[str]],
        widths: list[float],
        *,
        x: float = MARGIN,
        ruled: bool = True,
        header_rows: int = 1,
        spans: dict[tuple[int, int], int] | None = None,
        row_height: float = 18,
        record: bool = True,
    ) -> None:
        spans = spans or {}
        top = self.y
        for r, row in enumerate(rows):
            left = x
            c = 0
            while c < len(row):
                span = spans.get((r, c), 1)
                cell_width = sum(widths[c : c + span])
                bottom = self.y - row_height
                if ruled:
                    if r < header_rows:
                        self.canvas.setFillColor(HexColor("#e8f0e8"))
                        self.canvas.rect(left, bottom, cell_width, row_height, fill=1, stroke=1)
                        self.canvas.setFillColor(black)
                    else:
                        self.canvas.rect(left, bottom, cell_width, row_height, fill=0, stroke=1)
                font = "Helvetica-Bold" if r < header_rows else "Helvetica"
                self.canvas.setFont(font, 9)
                if c > 0 and r >= header_rows:
                    self.canvas.drawRightString(left + cell_width - 5, bottom + 5.5, row[c])
                else:
                    self.canvas.drawString(left + 5, bottom + 5.5, row[c])
                left += cell_width
                c += span
            self.y -= row_height
        if record:
            self.blocks.append(
                Expected(
                    "table",
                    " ".join(cell for row in rows for cell in row if cell),
                    self.page,
                    None,
                    (x / WIDTH, (HEIGHT - top) / HEIGHT, sum(widths) / WIDTH, (top - self.y) / HEIGHT),
                )
            )
            self.tables.append(rows)
        self.y -= 16

    def furniture(self, header: str, folio: str) -> None:
        self.canvas.setFont("Helvetica", 8)
        self.canvas.drawString(MARGIN, HEIGHT - 32, header)
        self.canvas.drawCentredString(WIDTH / 2, 28, folio)

    def finish(self, name: str, **kwargs: object) -> Sample:
        self.canvas.showPage()
        self.canvas.save()
        return Sample(
            name, self.buffer.getvalue(), self.page, self.blocks, self.tables, **kwargs  # type: ignore[arg-type]
        )


def sentence(seed: int, count: int = 3) -> str:
    rng = random.Random(seed)
    return " ".join(f"{rng.choice(LOREM)} (ref {seed}-{i})." for i in range(count))


# ── Documents ───────────────────────────────────────────────────────────────


def simple() -> Sample:
    b = Builder()
    b.heading("Quarterly Operations Review", 1)
    b.para(sentence(1))
    b.heading("Highlights", 2)
    b.para(sentence(2, 2))
    for i, item in enumerate(("Uptime reached 99.95 percent", "Two sites were consolidated", "Hiring closed on plan")):
        b.text("list", item, prefix="\u2022", gap=8 if i == 2 else 2)
    b.heading("Regional detail", 3)
    b.para(sentence(3, 2))
    b.heading("Next steps", 2)
    for i, item in enumerate(("Confirm the budget", "Publish the schedule")):
        b.text("list", item, prefix=f"{i + 1}.", gap=8 if i else 2)
    b.para(sentence(4))
    return b.finish("simple")


def two_column() -> Sample:
    b = Builder()
    column = (WIDTH - 2 * MARGIN - 22) / 2
    furniture = ["Journal of Applied Records"]
    for page in range(2):
        b.furniture(furniture[0], str(page + 1))
        if page == 0:
            b.heading("Measuring Records Quality at Scale", 1)
            b.para(sentence(10, 2))
        top = b.y
        for col in range(2):
            b.y = top
            x = MARGIN + col * (column + 22)
            b.heading(f"Section {page * 2 + col + 1} findings", 2, x=x, width=column)
            for n in range(3):
                b.para(sentence(20 + page * 10 + col * 5 + n, 2), x=x, width=column)
        if page == 0:
            b.new_page()
    return b.finish("two_column", furniture=furniture)


def ruled_tables() -> Sample:
    b = Builder()
    b.heading("Regional Revenue", 1)
    b.para(sentence(30, 2))
    b.table(
        [
            ["Region", "Q1", "Q2", "Change"],
            ["North", "1,204.50", "1,310.75", "8.8%"],
            ["South", "980.00", "1,002.10", "2.3%"],
            ["East", "(45.20)", "12.00", "n/a"],
        ],
        [140, 90, 90, 90],
    )
    b.para(sentence(31, 1))
    b.table(
        [
            ["Site", "Headcount", "", "Budget"],
            ["", "Plan", "Actual", ""],
            ["Leeds", "40", "38", "1.2m"],
            ["Porto", "25", "27", "0.8m"],
        ],
        [120, 90, 90, 110],
        header_rows=2,
        spans={(0, 1): 2},
    )
    b.para(sentence(32, 1))
    return b.finish("ruled_tables")


def multipage_table() -> Sample:
    b = Builder()
    b.heading("Asset Register", 1)
    header = ["Asset", "Serial", "Value"]
    rows = [[f"Unit {i:03d}", f"SN-{7000 + i}", f"{i * 13.5:,.2f}"] for i in range(1, 91)]
    widths = [180.0, 140.0, 120.0]
    index = 0
    first_page = b.page
    while index < len(rows):
        capacity = int((b.y - MARGIN) // 18) - 1
        b.table([header, *rows[index : index + capacity]], widths, record=False)
        index += capacity
        if index < len(rows):
            b.new_page()
    full = [header, *rows]
    b.blocks.append(Expected("table", " ".join(c for r in full for c in r), first_page))
    b.tables.append(full)
    b.para(sentence(40, 1))
    return b.finish("multipage_table")


def borderless_table() -> Sample:
    b = Builder()
    b.heading("Statement of Income", 1)
    b.para(sentence(50, 2))
    b.table(
        [
            ["Item", "2025", "2024"],
            ["Revenue", "48,210", "44,900"],
            ["Cost of sales", "(21,400)", "(20,150)"],
            ["Gross profit", "26,810", "24,750"],
            ["Operating expenses", "(14,002)", "(13,870)"],
            ["Net income", "12,808", "10,880"],
        ],
        [220, 110, 110],
        ruled=False,
    )
    b.para(sentence(51, 2))
    return b.finish("borderless_table")


def contract() -> Sample:
    b = Builder()
    furniture = ["Master Services Agreement - Confidential"]
    b.furniture(furniture[0], "Page 1 of 3")
    b.heading("Master Services Agreement", 1)
    b.para("This agreement is made between Alder Systems Ltd and Birch Holdings plc on 14 March 2025.")
    clauses = ("Definitions", "Payment Terms", "Employee Benefits", "Confidentiality", "Termination", "Governing Law")
    special = {
        "Payment Terms": "Invoices are payable within thirty days of receipt. Late amounts accrue interest at four percent.",
        "Employee Benefits": "Staff assigned to the services receive health insurance, paid parental leave and a pension contribution of six percent.",
        "Termination": "Either party may terminate this agreement by giving ninety days written notice.",
    }
    for number, title in enumerate(clauses, 1):
        if number in (3, 5):
            b.new_page()
            b.furniture(furniture[0], f"Page {b.page} of 3")
        b.heading(f"{number}. {title}", 2)
        b.para(special.get(title, sentence(60 + number, 3)))
        b.para(sentence(70 + number, 4))
    return b.finish("contract", furniture=furniture)


def _photo(seed: int = 3) -> ImageReader:
    from PIL import Image

    rng = random.Random(seed)
    small = Image.new("RGB", (24, 16))
    small.putdata([(rng.randrange(256), rng.randrange(256), rng.randrange(256)) for _ in range(24 * 16)])
    return ImageReader(small.resize((480, 320)))


def figures() -> Sample:
    b = Builder()
    b.heading("Site Survey", 1)
    b.para(sentence(80, 2))
    b.canvas.drawImage(_photo(), MARGIN, b.y - 180, width=270, height=180)
    b.blocks.append(Expected("figure", "", b.page, None, (MARGIN / WIDTH, (HEIGHT - b.y) / HEIGHT, 270 / WIDTH, 180 / HEIGHT)))
    b.y -= 190
    b.text("caption", "Figure 1: Ground conditions at the northern site.", size=8.5, font="Helvetica-Oblique")
    b.para(sentence(81, 3))
    return b.finish("figures")


def form() -> Sample:
    b = Builder()
    b.heading("Supplier Registration", 1)
    b.para("Complete every field before returning this form to the procurement office.")
    fields = {"company_name": "Alder Systems Ltd", "contact_email": "ops@alder.example", "vat_registered": "Yes"}
    for name in ("company_name", "contact_email"):
        b.canvas.setFont("Helvetica", 10)
        label = name.replace("_", " ").capitalize()
        b.canvas.drawString(MARGIN, b.y - 14, label)
        b.blocks.append(Expected("paragraph", label, b.page))
        b.canvas.acroForm.textfield(
            name=name, value=fields[name], x=MARGIN + 130, y=b.y - 20, width=220, height=18, fontSize=10
        )
        b.y -= 32
    b.canvas.drawString(MARGIN, b.y - 14, "Vat registered")
    b.blocks.append(Expected("paragraph", "Vat registered", b.page))
    b.canvas.acroForm.checkbox(name="vat_registered", checked=True, x=MARGIN + 130, y=b.y - 18, size=14)
    b.y -= 40
    return b.finish("form", form_fields=fields)


def accents() -> Sample:
    b = Builder()
    b.heading("Résumé général de l'exercice", 1)
    b.para("Le comité a approuvé les états financiers après vérification des écarts constatés à Besançon.")
    b.heading("Überblick der Geschäftsführung", 2)
    b.para("Die Maßnahmen führten zu höheren Erträgen und größerer Zufriedenheit der Mitarbeiter in Köln.")
    return b.finish("accents")


# ── Harder layouts ──────────────────────────────────────────────────────────
#
# Written after the engine's first version, to find what the easier documents
# above did not.


def three_column() -> Sample:
    b = Builder()
    column = (WIDTH - 2 * MARGIN - 32) / 3
    b.heading("Newsletter of the Records Office", 1)
    top = b.y
    for col in range(3):
        b.y = top
        x = MARGIN + col * (column + 16)
        b.heading(f"Story {col + 1}", 2, x=x, width=column)
        for n in range(2 + col % 2):
            b.para(sentence(200 + col * 10 + n, 2), size=9, x=x, width=column)
    return b.finish("three_column")


def column_table() -> Sample:
    """An unruled table inside the left column, prose alongside it."""
    b = Builder()
    column = (WIDTH - 2 * MARGIN - 24) / 2
    b.heading("Trial Results", 1)
    top = b.y
    b.para(sentence(210, 2), width=column)
    b.table(
        [["Arm", "Mean", "SD"], ["Control", "4.21", "0.80"], ["Low dose", "5.02", "0.77"], ["High dose", "6.90", "0.91"]],
        [100, 60, 60], ruled=False,
    )
    b.para(sentence(211, 2), width=column)
    b.y = top
    for n in range(4):
        b.para(sentence(212 + n, 2), x=MARGIN + column + 24, width=column)
    return b.finish("column_table")


def justified() -> Sample:
    """Fully justified text in a serif face, with numbered subheadings."""
    b = Builder()
    b.heading("1 Introduction", 1)
    for number in ("1.1 Background", "1.2 Scope of work"):
        b.text("heading", number, size=12, font="Times-Bold", level=2, gap=8)
        text = sentence(220 + len(number), 4)
        width = WIDTH - 2 * MARGIN
        lines = simpleSplit(text, "Times-Roman", 11, width)
        for index, line in enumerate(lines):
            natural = b.canvas.stringWidth(line, "Times-Roman", 11)
            gaps = line.count(" ")
            obj = b.canvas.beginText(MARGIN, b.y - 11)
            obj.setFont("Times-Roman", 11)
            obj.setWordSpace((width - natural) / gaps if gaps and index < len(lines) - 1 else 0)
            obj.textOut(line)
            b.canvas.drawText(obj)
            b.y -= 14
        b.blocks.append(Expected("paragraph", text, b.page))
        b.y -= 10
    return b.finish("justified")


def bar_chart() -> Sample:
    b = Builder()
    b.heading("Volume Report", 1)
    b.para(sentence(230, 2))
    top = b.y
    base = b.y - 170
    b.canvas.line(MARGIN, base, MARGIN + 260, base)
    b.canvas.line(MARGIN, base, MARGIN, b.y)
    for i, value in enumerate((60, 95, 130, 82, 150)):
        b.canvas.setFillColor(HexColor("#4f8a5b"))
        b.canvas.rect(MARGIN + 18 + i * 48, base, 30, value, fill=1, stroke=0)
        b.canvas.setFillColor(black)
        b.canvas.setFont("Helvetica", 7)
        b.canvas.drawString(MARGIN + 22 + i * 48, base + 3, f"Q{i + 1}")
    b.blocks.append(Expected("figure", "Q1 Q2 Q3 Q4 Q5", b.page, None, (MARGIN / WIDTH, (HEIGHT - top) / HEIGHT, 260 / WIDTH, 170 / HEIGHT)))
    b.y = base - 12
    b.text("caption", "Figure 2: Volume by quarter.", size=8.5, font="Helvetica-Oblique")
    b.para(sentence(231, 2))
    return b.finish("bar_chart")


def booktabs() -> Sample:
    """Horizontal rules only, a spanning header and gaps in the body, plus a
    vertical margin stamp: the shape of most tables in typeset papers."""
    b = Builder()
    b.canvas.saveState()
    b.canvas.translate(24, 300)
    b.canvas.rotate(90)
    b.canvas.setFont("Times-Roman", 16)
    b.canvas.drawString(0, 0, "Preprint 2506.01234 posted 2 June 2025")
    b.canvas.restoreState()
    b.heading("Model comparison", 1)
    b.para(sentence(250, 3))
    rows = [
        ["Model", "BLEU", "", "Cost", ""],
        ["", "EN-DE", "EN-FR", "EN-DE", "EN-FR"],
        ["ByteNet [18]", "23.75", "", "", ""],
        ["Deep-Att + PosUnk [39]", "", "39.2", "", "1.0e20"],
        ["GNMT + RL [38]", "24.6", "39.92", "2.3e19", "1.4e20"],
        ["Transformer (big)", "28.4", "41.8", "2.3e19", ""],
    ]
    widths = [150.0, 60.0, 60.0, 70.0, 70.0]
    left, top = MARGIN + 20, b.y
    right = left + sum(widths)
    b.canvas.line(left, top, right, top)
    for r, row in enumerate(rows):
        x = left
        for c, value in enumerate(row):
            b.canvas.setFont("Times-Roman", 10)
            if r == 0 and c in (1, 3):
                b.canvas.drawCentredString(x + (widths[c] + widths[c + 1]) / 2, b.y - 11, value)
            elif c:
                b.canvas.drawCentredString(x + widths[c] / 2, b.y - 11, value)
            else:
                b.canvas.drawString(x + 4, b.y - 11, value)
            x += widths[c]
        b.y -= 14
        if r in (1, len(rows) - 1):
            b.canvas.line(left, b.y - 1, right, b.y - 1)
    b.blocks.append(Expected("table", " ".join(v for row in rows for v in row if v), 1, None,
                             (left / WIDTH, (HEIGHT - top) / HEIGHT, sum(widths) / WIDTH, (top - b.y) / HEIGHT)))
    b.tables.append(rows)
    b.y -= 14
    b.para(sentence(251, 3))
    b.blocks.append(Expected("paragraph", "Preprint 2506.01234 posted 2 June 2025", 1))
    return b.finish("booktabs")


def footnotes() -> Sample:
    b = Builder()
    b.heading("Policy Memorandum", 1)
    for n in range(4):
        b.para(sentence(240 + n, 3))
    b.y = 110
    b.canvas.line(MARGIN, b.y + 4, MARGIN + 120, b.y + 4)
    b.text("footnote", "1 Figures exclude discontinued operations and are stated before tax.", size=7.5, gap=4)
    return b.finish("footnotes")


def front_matter() -> Sample:
    """A paper's title page: centred author groups, uneven from row to row."""
    b = Builder()
    b.heading("Learning Structure From Archived Records", 1)
    groups = [
        [("Ada Lindqvist", "North Institute", "ada@north.example"), ("Bo Okafor", "North Institute", "bo@north.example"),
         ("Chen Marsh", "Harbour Research", "chen@harbour.example"), ("Dara Whitcombe", "Harbour Research", "dara@harbour.example")],
        [("Eli Fontaine", "University of Westmere", "eli@westmere.example"), ("Farah Quist", "North Institute", "farah@north.example"),
         ("Gus Adeyemi", "Harbour Research", "gus@harbour.example")],
    ]
    for group in groups:
        width = (WIDTH - 2 * MARGIN) / len(group)
        for column, lines in enumerate(group):
            x = MARGIN + column * width
            for n, line in enumerate(lines):
                b.canvas.setFont("Helvetica-Bold" if n == 0 else "Helvetica", 9)
                b.canvas.drawCentredString(x + width / 2, b.y - 9 - n * 11, line)
            box = (x / WIDTH, (HEIGHT - b.y) / HEIGHT, width / WIDTH, 35 / HEIGHT)
            b.blocks.append(Expected("paragraph", " ".join(lines), b.page, None, box))
        b.y -= 44
    b.heading("Abstract", 2)
    b.para(sentence(300, 3))
    b.para(sentence(301, 3))
    return b.finish("front_matter")


def rotated() -> Sample:
    """The simple document with its pages stored sideways and rotated on display."""
    import pypdfium2 as pdfium
    import pypdfium2.raw as raw

    source = simple()
    document = pdfium.PdfDocument(source.pdf)
    page = document[0]
    # Turn the content a quarter one way and the page a quarter the other.
    matrix = raw.FS_MATRIX(0, 1, -1, 0, HEIGHT, 0)
    raw.FPDFPage_TransFormWithClip(page, matrix, None)
    page.set_mediabox(0, 0, HEIGHT, WIDTH)
    page.set_cropbox(0, 0, HEIGHT, WIDTH)
    page.set_rotation(90)
    out = io.BytesIO()
    document.save(out)
    return Sample("rotated", out.getvalue(), 1, source.blocks)


def long_report(pages: int = 100) -> Sample:
    b = Builder()
    furniture = ["Annual Compliance Dossier"]
    for page in range(1, pages + 1):
        b.furniture(furniture[0], str(page))
        b.heading(f"Chapter {page} overview", 1 if page == 1 else 2)
        for n in range(5):
            b.para(sentence(page * 100 + n, 3))
        if page < pages:
            b.new_page()
    return b.finish(f"long_{pages}", furniture=furniture)


# ── Scans ───────────────────────────────────────────────────────────────────


def rasterise(sample: Sample, name: str, scan_pages: list[int], *, dpi: int = 200, noise: bool = True) -> Sample:
    """Replace ``scan_pages`` with noisy page images, as a flatbed would."""
    import numpy as np
    import pypdfium2 as pdfium
    from PIL import Image, ImageFilter

    source = pdfium.PdfDocument(sample.pdf)
    output = pdfium.PdfDocument.new()
    for index in range(len(source)):
        if index + 1 not in scan_pages:
            output.import_pages(source, [index])
            continue
        image = source[index].render(scale=dpi / 72).to_pil().convert("L")
        if noise:
            image = image.filter(ImageFilter.GaussianBlur(0.6))
            pixels = np.asarray(image, dtype=np.int16)
            grain = np.random.default_rng(index).normal(0, 9, pixels.shape)
            image = Image.fromarray(np.clip(pixels + grain, 0, 255).astype("uint8"))
        page_buffer = io.BytesIO()
        canvas = Canvas(page_buffer, pagesize=A4, invariant=1)
        canvas.setFillColor(white)
        canvas.drawImage(ImageReader(image), 0, 0, WIDTH, HEIGHT)
        canvas.showPage()
        canvas.save()
        output.import_pages(pdfium.PdfDocument(page_buffer.getvalue()), [0])
    result = io.BytesIO()
    output.save(result)
    return Sample(
        name, result.getvalue(), sample.pages, sample.blocks, sample.tables,
        furniture=sample.furniture, scanned_pages=scan_pages,
    )


BUILDERS: dict[str, Callable[[], Sample]] = {
    "simple": simple,
    "two_column": two_column,
    "ruled_tables": ruled_tables,
    "multipage_table": multipage_table,
    "borderless_table": borderless_table,
    "contract": contract,
    "figures": figures,
    "form": form,
    "accents": accents,
    "three_column": three_column,
    "column_table": column_table,
    "justified": justified,
    "bar_chart": bar_chart,
    "booktabs": booktabs,
    "footnotes": footnotes,
    "front_matter": front_matter,
    "rotated": rotated,
    "scanned": lambda: rasterise(simple(), "scanned", [1]),
    "scanned_table": lambda: rasterise(ruled_tables(), "scanned_table", [1]),
    "hybrid": lambda: rasterise(contract(), "hybrid", [2]),
    "scanned_columns": lambda: rasterise(three_column(), "scanned_columns", [1]),
}


@lru_cache(maxsize=None)
def load(name: str) -> Sample:
    return BUILDERS[name]()
