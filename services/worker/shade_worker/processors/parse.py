"""Parse a PDF and store everything derived from it."""

from __future__ import annotations

import hashlib
import logging
import time
from collections.abc import Callable
from datetime import datetime, timezone

from pydantic import ValidationError

from ..config import Settings
from ..engine.pipeline import ENGINE_NAME, ENGINE_VERSION, Asset, DocumentError, parse_pdf
from ..engine.render import render
from ..models import (
    MIME_JSON,
    MIME_MARKDOWN,
    STAGE_PERCENT,
    ArtifactReport,
    AssetDescriptor,
    DocumentDescriptor,
    JobDocumentSummary,
    JobEnvelope,
    JobMetrics,
    ParseJobInput,
    ParseResult,
    ProcessorMetadata,
    to_wire_json,
)
from ..storage import ObjectMissingError, Storage

logger = logging.getLogger(__name__)

Report = Callable[[str, int, str | None], None]


def load_result(storage: Storage, key: str) -> ParseResult:
    try:
        return ParseResult.model_validate_json(storage.read(key))
    except ObjectMissingError as exc:
        raise DocumentError("SOURCE_EXPIRED", "The parsed result is no longer available. Upload the document again.") from exc
    except ValidationError as exc:
        raise DocumentError("PROCESSOR_ERROR", "The stored parse was written by an incompatible version. Parse the document again.") from exc


def parse_document(
    envelope: JobEnvelope, settings: Settings, storage: Storage, report: Report
) -> tuple[ParseResult, list[ArtifactReport], JobDocumentSummary, JobMetrics]:
    started = time.monotonic()
    options = envelope.input if isinstance(envelope.input, ParseJobInput) else ParseJobInput()
    source = envelope.document
    report("FETCHING", STAGE_PERCENT["FETCHING"], None)
    if source.storage_key is None:
        raise DocumentError("SOURCE_EXPIRED", "The uploaded file has been deleted. Upload the document again.")
    try:
        data = storage.read(source.storage_key)
    except ObjectMissingError as exc:
        raise DocumentError("SOURCE_EXPIRED", "The uploaded file is no longer available. Upload the document again.") from exc
    if len(data) > settings.max_document_bytes:
        raise DocumentError("FILE_TOO_LARGE", f"This file is larger than the {settings.max_document_bytes // 1_048_576} MB limit.")
    if source.source_sha256 and hashlib.sha256(data).hexdigest() != source.source_sha256:
        raise DocumentError("SOURCE_CHANGED", "The uploaded file changed after validation. Upload it again before processing.")

    prefix = f"artifacts/{envelope.document_id}/{envelope.job_id}"
    artifacts: list[ArtifactReport] = []

    def store(kind: str, name: str, body: bytes, mime_type: str, label: str) -> None:
        written = storage.write(f"{prefix}/{name}", body, mime_type)
        artifacts.append(ArtifactReport(type=kind, storage_key=written.storage_key, mime_type=mime_type, size_bytes=written.size_bytes, label=label))

    figures: list[AssetDescriptor] = []

    def keep(asset: Asset) -> None:
        if asset.kind == "page":
            store("PAGE_IMAGE", f"pages/{asset.name}", asset.data, asset.mime_type, asset.name)
            return
        store("ASSET", f"assets/{asset.name}", asset.data, asset.mime_type, asset.name)
        figures.append(AssetDescriptor(
            name=asset.name, mime_type=asset.mime_type, page_number=asset.page_number,
            width=asset.width, height=asset.height, caption=asset.caption,
        ))

    first, last = STAGE_PERCENT["PARSING"], STAGE_PERCENT["LAYOUT"]
    stages = {"layout": "LAYOUT", "figures": "IMAGES", "structure": "STRUCTURE"}

    def progress(phase: str, done: int, total: int) -> None:
        if phase == "read":
            report("PARSING", first + (last - first) * done // max(1, total), f"Read page {done} of {total}")
        else:
            report(stages[phase], STAGE_PERCENT[stages[phase]], None)

    parsed = parse_pdf(
        data, max_pages=settings.max_pages, max_scanned_pages=settings.max_scanned_pages,
        extract_images=options.extract_images, keep_furniture=options.keep_furniture,
        previews=settings.page_previews, ocr_enabled=settings.ocr_enabled, progress=progress, sink=keep,
    )

    report("MARKDOWN", STAGE_PERCENT["MARKDOWN"], None)
    result = ParseResult(
        document=DocumentDescriptor(
            id=envelope.document_id, filename=source.filename, mime_type=source.mime_type, size_bytes=len(data),
            page_count=len(parsed.pages), title=parsed.title, author=parsed.author,
        ),
        pages=parsed.pages, chunks=parsed.chunks, sections=parsed.sections, assets=figures, warnings=parsed.warnings,
        metadata=ProcessorMetadata(
            engine=ENGINE_NAME, version=ENGINE_VERSION, duration_ms=int((time.monotonic() - started) * 1000),
            processed_at=datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        ),
    )
    report("PERSISTING", STAGE_PERCENT["PERSISTING"], None)
    markdown = parsed.markdown.encode()
    store("MARKDOWN", "document.md", markdown, MIME_MARKDOWN, "standard")
    for profile in ("agent", "compact", "full"):
        store("MARKDOWN", f"document.{profile}.md", render(parsed.chunks, profile).encode(), MIME_MARKDOWN, profile)
    store("JSON", "document.json", to_wire_json(result).encode(), MIME_JSON, "document")

    summary = JobDocumentSummary(page_count=len(parsed.pages), title=parsed.title, author=parsed.author, summary=parsed.summary)
    metrics = JobMetrics(
        chunk_count=len(parsed.chunks), asset_count=len(figures), table_count=sum(c.type == "table" for c in parsed.chunks),
        markdown_bytes=len(markdown), scanned_pages=sum(p.kind == "scanned" for p in parsed.pages),
    )
    return result, artifacts, summary, metrics
