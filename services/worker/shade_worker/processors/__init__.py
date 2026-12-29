"""What each operation does. ``run`` is the only entry point."""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from datetime import datetime, timezone

from ..config import Settings
from ..engine.pipeline import ENGINE_NAME, ENGINE_VERSION, DocumentError
from ..extraction.service import extract
from ..llm import LLMProvider, ProviderError, create_provider
from ..models import (
    MIME_JSON,
    ArtifactReport,
    ClassifyJobInput,
    ExtractJobInput,
    JobDocumentSummary,
    JobEnvelope,
    JobMetadata,
    JobMetrics,
    ParseResult,
    ProcessingOutput,
    SchemaField,
    to_wire,
)
from ..storage import Storage
from .parse import load_result, parse_document

__all__ = ["DocumentError", "ProviderError", "run"]

#: ``report(stage, percent, message)``. Raises when the job must stop.
Report = Callable[[str, int, str | None], None]


def run(
    envelope: JobEnvelope, settings: Settings, storage: Storage, report: Report,
    *, provider: Callable[[Settings], LLMProvider] = create_provider,
) -> ProcessingOutput:
    """Do the work of one job. Stores every artifact before returning.

    Extraction and classification read the stored parse when there is one, so
    they still work after the source file has been deleted. Otherwise the
    document is parsed first and both results are reported.
    """
    started = time.monotonic()
    needs_model = isinstance(envelope.input, (ExtractJobInput, ClassifyJobInput))
    # Fail on a missing provider before spending minutes parsing.
    model = provider(settings) if needs_model else None

    artifacts: list[ArtifactReport] = []
    if envelope.document.parse_key:
        report("FETCHING", 5, None)
        result = load_result(storage, envelope.document.parse_key)
        summary, metrics = _describe(result)
    else:
        scale = 0.5 if needs_model else 1.0
        parsed = parse_document(envelope, settings, storage, lambda stage, pct, note: report(stage, int(pct * scale), note))
        result, artifacts, summary, metrics = parsed

    engine, version = ENGINE_NAME, ENGINE_VERSION
    if model is not None:
        report("EXTRACTING", 50, None)
        try:
            artifact, usage = _with_model(envelope, result, model, storage, report)
        except ProviderError:
            # Parsing is already durable work. Register those artifacts and an
            # explicit unavailable model result instead of losing the parse or
            # automatically repeating a potentially paid call on job retry.
            artifact = _model_unavailable(envelope, storage)
            artifacts.append(artifact)
            return ProcessingOutput(
                artifacts=artifacts, document=summary, metrics=metrics,
                metadata=JobMetadata(engine=ENGINE_NAME, version=ENGINE_VERSION, duration_ms=int((time.monotonic() - started) * 1000)),
            )
        artifacts.append(artifact)
        metrics.input_tokens, metrics.output_tokens = usage.input_tokens, usage.output_tokens
        engine, version = usage.provider, usage.model
    return ProcessingOutput(
        artifacts=artifacts, document=summary, metrics=metrics,
        metadata=JobMetadata(engine=engine, version=version, duration_ms=int((time.monotonic() - started) * 1000)),
    )


def _model_unavailable(envelope: JobEnvelope, storage: Storage) -> ArtifactReport:
    warning = "The model step did not complete. Parsing results were saved; retry model processing later."
    prefix = f"artifacts/{envelope.document_id}/{envelope.job_id}"
    if isinstance(envelope.input, ExtractJobInput):
        body = {
            "schemaVersion": 1, "schemaName": envelope.input.schema_name, "status": "unavailable",
            "data": {}, "fields": [], "warnings": [warning],
            "usage": None,
        }
        name, label = "extraction.json", "extraction"
    else:
        assert isinstance(envelope.input, ClassifyJobInput)
        body = {
            "schemaVersion": 1, "label": None, "status": "unavailable", "evidence": None,
            "alternatives": [], "classes": [to_wire(item) for item in envelope.input.classes], "warnings": [warning],
            "usage": None,
        }
        name, label = "classification.json", "classification"
    body["createdAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    written = storage.write(f"{prefix}/{name}", json.dumps(body, ensure_ascii=False).encode(), MIME_JSON)
    return ArtifactReport(type="JSON", storage_key=written.storage_key, mime_type=MIME_JSON, size_bytes=written.size_bytes, label=label)


def _with_model(envelope: JobEnvelope, result: ParseResult, model: LLMProvider, storage: Storage, report: Report):
    def advance(done: int, total: int) -> None:
        report("EXTRACTING", 50 + int(38 * done / total), f"Read part {done} of {total}" if total > 1 else None)

    job = envelope.input
    prefix = f"artifacts/{envelope.document_id}/{envelope.job_id}"
    if isinstance(job, ExtractJobInput):
        found = extract(result.chunks, job.fields, job.schema_name, model, progress=advance)
        body, name, label = to_wire(found), "extraction.json", "extraction"
    else:
        assert isinstance(job, ClassifyJobInput)
        choices = "; ".join(f"{c.name}: {c.description}" if c.description else c.name for c in job.classes)
        question = SchemaField(
            name="class", type="enum", options=[c.name for c in job.classes],
            description=f"The one class that best describes the whole document. Quote the passage that shows it. Leave empty if none fits. Classes: {choices}",
        )
        found = extract(result.chunks, [question], "classification", model, progress=advance)
        decision = found.fields[0]
        body = {
            "schemaVersion": 1, "label": found.data["class"], "status": decision.status,
            "evidence": to_wire(decision.evidence) if decision.evidence else None,
            "alternatives": decision.alternatives, "classes": [to_wire(c) for c in job.classes],
            "warnings": found.warnings, "usage": to_wire(found.usage),
        }
        name, label = "classification.json", "classification"
    body["createdAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    report("PERSISTING", 92, None)
    written = storage.write(f"{prefix}/{name}", json.dumps(body, ensure_ascii=False).encode(), MIME_JSON)
    return ArtifactReport(type="JSON", storage_key=written.storage_key, mime_type=MIME_JSON, size_bytes=written.size_bytes, label=label), found.usage


def _describe(result: ParseResult) -> tuple[JobDocumentSummary, JobMetrics]:
    return (
        JobDocumentSummary(page_count=len(result.pages), title=result.document.title, author=result.document.author),
        JobMetrics(
            chunk_count=len(result.chunks), asset_count=len(result.assets),
            table_count=sum(c.type == "table" for c in result.chunks),
            scanned_pages=sum(p.kind == "scanned" for p in result.pages),
        ),
    )


