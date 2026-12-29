from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from shade_worker.callbacks import LeaseLost  # noqa: E402
from shade_worker.config import Settings  # noqa: E402
from shade_worker.llm import Completion  # noqa: E402
from shade_worker.models import JobError, ProcessingOutput  # noqa: E402
from shade_worker.storage import LocalStorage  # noqa: E402


class FakeCallbacks:
    """The API's side of the protocol, in memory."""

    def __init__(self, *, claim: bool = True) -> None:
        self.claim = claim
        self.lease_lost = False
        self.calls: list[tuple[str, Any]] = []

    def start(self, job_id: str, attempt: int) -> int | None:
        self.calls.append(("start", attempt))
        return 3 if self.claim else None

    def progress(self, job_id: str, attempt: int, stage: str, percent: int, message: str | None = None) -> None:
        self._guard()
        self.calls.append(("progress", (stage, percent)))

    def heartbeat(self, job_id: str, attempt: int) -> None:
        self._guard()
        self.calls.append(("heartbeat", attempt))

    def complete(self, job_id: str, attempt: int, output: ProcessingOutput) -> None:
        self._guard()
        self.calls.append(("complete", output))

    def fail(self, job_id: str, attempt: int, error: JobError) -> None:
        self._guard()
        self.calls.append(("fail", error))

    def _guard(self) -> None:
        if self.lease_lost:
            raise LeaseLost("lost")

    def named(self, name: str) -> list[Any]:
        return [value for key, value in self.calls if key == name]


class FakeModel:
    """A provider that returns prepared answers and records what it was sent."""

    name = "fake"

    def __init__(self, *answers: dict[str, Any]) -> None:
        self.answers = list(answers)
        self.prompts: list[str] = []
        self.schemas: list[dict[str, Any]] = []
        self.max_outputs: list[int | None] = []

    def complete_json(self, *, system: str, prompt: str, schema: dict[str, Any], schema_name: str, max_output_tokens: int | None = None) -> Completion:
        self.prompts.append(prompt)
        self.schemas.append(schema)
        self.max_outputs.append(max_output_tokens)
        return Completion(self.answers.pop(0), "fake-1", 100, 20)


def envelope(operation: str = "PARSE", **changes: Any) -> dict[str, Any]:
    inputs = {
        "PARSE": {"extractImages": True, "keepFurniture": False},
        "EXTRACT": {"schemaName": "Invoice", "fields": [{"name": "total", "type": "number"}]},
        "SPLIT": {"query": "termination", "limit": 5},
        "CLASSIFY": {"classes": [{"name": "report"}, {"name": "invoice", "description": "A bill"}]},
    }
    body = {
        "protocolVersion": 2, "jobId": "job_1", "documentId": "doc_1", "operation": operation, "input": inputs[operation],
        "document": {"filename": "a.pdf", "mimeType": "application/pdf", "sizeBytes": 10, "storageKey": "raw/a.pdf", "parseKey": None},
        "attempt": 1, "enqueuedAt": "2026-01-01T00:00:00.000Z",
    }
    document = changes.pop("document", {})
    return {**body, **changes, "document": {**body["document"], **document}}


def payload(operation: str = "PARSE", **changes: Any) -> str:
    return json.dumps(envelope(operation, **changes))


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(storage_root=tmp_path, worker_id="test", ocr_enabled=False)


@pytest.fixture
def storage(settings: Settings) -> LocalStorage:
    return LocalStorage(settings.storage_root)
