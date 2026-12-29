from __future__ import annotations

import hashlib
import json

import pytest
from benchmarks import corpus
from conftest import FakeModel, envelope
from shade_worker.models import JobEnvelope, ParseResult
from shade_worker.processors import DocumentError, ProviderError, run
from shade_worker.storage import StorageError


def job(operation: str = "PARSE", **changes) -> JobEnvelope:
    return JobEnvelope.model_validate(envelope(operation, **changes))


def quiet(stage, percent, message=None) -> None:
    pass


@pytest.fixture
def stored(storage) -> None:
    storage.write("raw/a.pdf", corpus.load("ruled_tables").pdf, "application/pdf")


def test_parse_stores_every_output(stored, settings, storage) -> None:
    seen: list[tuple[str, int]] = []
    output = run(job(), settings, storage, lambda s, p, m=None: seen.append((s, p)))
    labels = {(a.type, a.label) for a in output.artifacts}
    assert {("MARKDOWN", p) for p in ("standard", "agent", "compact", "full")} <= labels
    assert ("JSON", "document") in labels and ("PAGE_IMAGE", "page-0001.webp") in labels
    for artifact in output.artifacts:
        assert len(storage.read(artifact.storage_key)) == artifact.size_bytes
    document = json.loads(storage.read("artifacts/doc_1/job_1/document.json"))
    assert document["schemaVersion"] == 2 and "chunk_id" in document["chunks"][0]
    assert ParseResult.model_validate(document).document.page_count == output.document.page_count
    assert output.metrics.table_count > 0
    percents = [p for _, p in seen]
    assert percents == sorted(percents) and seen[0][0] == "FETCHING" and seen[-1][0] == "PERSISTING"


def test_parse_rejects_source_changed_after_validation(stored, settings, storage) -> None:
    original = storage.read("raw/a.pdf")
    storage.write("raw/a.pdf", original + b"changed", "application/pdf")
    changed = job(document={"sourceSha256": hashlib.sha256(original).hexdigest()})
    with pytest.raises(DocumentError) as caught:
        run(changed, settings, storage, quiet)
    assert caught.value.code == "SOURCE_CHANGED"


def test_extract_uses_the_stored_parse_without_the_pdf(stored, settings, storage) -> None:
    run(job(), settings, storage, quiet)
    (settings.storage_root / "raw/a.pdf").unlink()
    ref = {"storageKey": None, "parseKey": "artifacts/doc_1/job_1/document.json"}
    output = run(job("EXTRACT", jobId="job_2", document=ref), settings, storage, quiet, provider=lambda s: FakeModel({"total": []}))
    assert [a.label for a in output.artifacts] == ["extraction"]
    assert json.loads(storage.read(output.artifacts[0].storage_key))["data"] == {"total": None}
    assert output.metadata.engine == "fake" and output.metrics.input_tokens == 100


def test_extract_parses_first_when_needed(stored, settings, storage) -> None:
    output = run(job("EXTRACT"), settings, storage, quiet, provider=lambda s: FakeModel({"total": []}))
    assert {"document", "extraction", "standard"} <= {a.label for a in output.artifacts}


def test_model_failure_preserves_parse_and_does_not_return_fabricated_values(stored, settings, storage) -> None:
    class BrokenModel:
        name = "fake"

        def complete_json(self, **_):
            raise ProviderError("unreadable response", retryable=True)

    output = run(job("EXTRACT"), settings, storage, quiet, provider=lambda s: BrokenModel())
    assert {"document", "standard", "extraction"} <= {artifact.label for artifact in output.artifacts}
    unavailable = json.loads(storage.read(next(a.storage_key for a in output.artifacts if a.label == "extraction")))
    assert unavailable["status"] == "unavailable"
    assert unavailable["data"] == {} and unavailable["fields"] == []
    assert output.metadata.engine == "shade-layout"


def test_classify(stored, settings, storage) -> None:
    heading = "Quarterly"
    model = FakeModel({"class": [{"value": "report", "block": "p1_b001", "quote": heading}]})
    output = run(job("CLASSIFY"), settings, storage, quiet, provider=lambda s: model)
    body = json.loads(storage.read(output.artifacts[-1].storage_key))
    assert set(model.schemas[0]["properties"]["class"]["items"]["properties"]["value"]["enum"]) == {"report", "invoice"}
    assert body["status"] in ("inferred", "verified", "unverified")
    assert (body["label"] is None) == (body["status"] == "unverified")


def test_missing_provider_fails_before_parsing(settings, storage) -> None:
    with pytest.raises(ProviderError):  # not SOURCE_EXPIRED: the file was never opened
        run(job("EXTRACT"), settings, storage, quiet)


@pytest.mark.parametrize("key", [None, "raw/gone.pdf"])
def test_deleted_source(settings, storage, key) -> None:
    with pytest.raises(DocumentError) as caught:
        run(job(document={"storageKey": key}), settings, storage, quiet)
    assert caught.value.code == "SOURCE_EXPIRED"


@pytest.mark.parametrize("key", ["../../etc/passwd", "/etc/passwd", "C:/x", "a\\..\\b", "a//b", ""])
def test_hostile_keys_never_reach_the_filesystem(storage, key) -> None:
    with pytest.raises(StorageError):
        storage.read(key)
    with pytest.raises(StorageError):
        storage.write(key, b"x", "text/plain")
