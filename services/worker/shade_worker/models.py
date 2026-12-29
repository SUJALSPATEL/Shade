"""Job protocol and result documents, as they appear on the wire.

Mirrors ``packages/shared/src/job-protocol.ts`` and ``types.ts``. Payloads that
cross HTTP are camelCase (``CamelModel``); the document representation inside
them is snake_case and lives in ``ir.py``.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, SerializeAsAny, model_validator
from pydantic.alias_generators import to_camel

from .ir import SCHEMA_VERSION, DocumentChunk, PageInfo, ParseWarning, Section

JOB_PROTOCOL_VERSION = 2

Operation = Literal["PARSE", "EXTRACT", "SPLIT", "CLASSIFY"]

JobStage = Literal[
    "ACCEPTED", "FETCHING", "PARSING", "LAYOUT", "IMAGES", "STRUCTURE", "MARKDOWN",
    "EXTRACTING", "VALIDATING", "SEARCHING", "PERSISTING", "DONE",
]

#: Where each stage sits on the progress bar. Reading pages dominates a parse,
#: so PARSING spans a range and moves with the page count.
STAGE_PERCENT: Mapping[str, int] = {
    "ACCEPTED": 0, "FETCHING": 3, "PARSING": 6, "LAYOUT": 78, "IMAGES": 82, "STRUCTURE": 86,
    "MARKDOWN": 88, "EXTRACTING": 40, "VALIDATING": 90, "PERSISTING": 94, "DONE": 100,
}

JobErrorCode = Literal[
    "UNSUPPORTED_FORMAT", "FILE_TOO_LARGE", "PAGE_LIMIT_EXCEEDED", "SCANNED_PAGE_LIMIT_EXCEEDED", "SOURCE_CHANGED", "CORRUPT_DOCUMENT",
    "ENCRYPTED_DOCUMENT", "NO_TEXT_LAYER", "SOURCE_EXPIRED", "PROVIDER_NOT_CONFIGURED",
    "PROVIDER_ERROR", "MODEL_TOKEN_LIMIT", "PROCESSOR_TIMEOUT", "PROCESSOR_ERROR", "WORKER_SHUTDOWN",
    "STORAGE_ERROR", "INTERNAL_ERROR",
]

SchemaFieldType = Literal[
    "string", "number", "integer", "boolean", "date", "enum", "object",
    "array<string>", "array<number>", "array<object>",
]

ArtifactType = Literal["MARKDOWN", "JSON", "ASSET", "PAGE_IMAGE"]

MIME_MARKDOWN = "text/markdown"
MIME_JSON = "application/json"


class CamelModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


def to_wire(model: BaseModel) -> dict[str, Any]:
    return model.model_dump(by_alias=True, mode="json")


def to_wire_json(model: BaseModel) -> str:
    return model.model_dump_json(by_alias=True)


# ── Results ─────────────────────────────────────────────────────────────────


class DocumentDescriptor(CamelModel):
    id: str
    filename: str
    mime_type: str
    size_bytes: int
    page_count: int
    title: str | None = None
    author: str | None = None


class AssetDescriptor(CamelModel):
    name: str
    mime_type: str
    page_number: int
    width: int
    height: int
    caption: str | None = None


class ProcessorMetadata(CamelModel):
    engine: str
    version: str
    duration_ms: int
    processed_at: str


class ParseResult(CamelModel):
    """``document.json``: the canonical representation, in full."""

    schema_version: int = SCHEMA_VERSION
    document: DocumentDescriptor
    pages: list[PageInfo]
    chunks: list[DocumentChunk]
    sections: list[Section]
    assets: list[AssetDescriptor]
    warnings: list[ParseWarning]
    metadata: ProcessorMetadata


# ── Extraction ──────────────────────────────────────────────────────────────


class SchemaField(CamelModel):
    name: str
    type: SchemaFieldType
    description: str | None = None
    required: bool | None = None
    #: Allowed values, for ``enum``.
    options: list[str] | None = None
    #: Children, for ``object`` and ``array<object>``.
    fields: list[SchemaField] | None = None


class ExtractionSchema(CamelModel):
    name: str
    fields: list[SchemaField]


# ── Envelope ────────────────────────────────────────────────────────────────


class ParseJobInput(CamelModel):
    extract_images: bool = True
    keep_furniture: bool = False


class ExtractJobInput(CamelModel):
    schema_name: str
    fields: list[SchemaField]


class SplitJobInput(CamelModel):
    query: str
    limit: int = 8


class ClassDefinition(CamelModel):
    name: str
    description: str | None = None


class ClassifyJobInput(CamelModel):
    classes: list[ClassDefinition]


_INPUTS: Mapping[str, type[CamelModel]] = {
    "PARSE": ParseJobInput, "EXTRACT": ExtractJobInput, "SPLIT": SplitJobInput, "CLASSIFY": ClassifyJobInput,
}


class EnvelopeDocument(CamelModel):
    filename: str
    mime_type: str
    size_bytes: int
    source_sha256: str | None = None
    #: Null once the source file has been deleted.
    storage_key: str | None = None
    #: The stored parse, when there is one. Extraction reads this, not the PDF.
    parse_key: str | None = None


class JobEnvelope(CamelModel):
    """What the API queues. Carries keys, never bytes and never credentials."""

    protocol_version: Literal[2]
    job_id: str
    document_id: str
    operation: Operation
    input: SerializeAsAny[CamelModel]
    document: EnvelopeDocument
    #: Fencing token: the API ignores reports from any other attempt.
    attempt: int
    enqueued_at: str

    @model_validator(mode="before")
    @classmethod
    def _typed_input(cls, data: Any) -> Any:
        """Read ``input`` as the operation says, rather than by what happens to fit."""
        if isinstance(data, dict) and isinstance(data.get("input"), dict) and data.get("operation") in _INPUTS:
            return {**data, "input": _INPUTS[data["operation"]].model_validate(data["input"])}
        return data


# ── Worker to API ───────────────────────────────────────────────────────────


class ArtifactReport(CamelModel):
    type: ArtifactType
    storage_key: str
    mime_type: str
    size_bytes: int
    label: str | None = None


class JobError(CamelModel):
    code: JobErrorCode
    message: str
    retryable: bool
    detail: str | None = None


class JobDocumentSummary(CamelModel):
    page_count: int
    title: str | None = None
    author: str | None = None
    summary: str | None = None


class JobMetrics(CamelModel):
    chunk_count: int = 0
    asset_count: int = 0
    table_count: int = 0
    markdown_bytes: int = 0
    scanned_pages: int = 0
    #: Provider usage, when a model was called.
    input_tokens: int | None = None
    output_tokens: int | None = None


class JobMetadata(CamelModel):
    engine: str
    version: str
    duration_ms: int


class ProcessingOutput(CamelModel):
    """What a processor returns, and exactly what ``complete`` reports."""

    artifacts: list[ArtifactReport]
    document: JobDocumentSummary
    metrics: JobMetrics = Field(default_factory=JobMetrics)
    metadata: JobMetadata
