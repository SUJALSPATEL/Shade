from __future__ import annotations

import io
import json
import signal
import time
import urllib.error
from dataclasses import replace
from pathlib import Path

import pytest
from conftest import FakeCallbacks, envelope, payload
from shade_worker.callbacks import CallbackClient, CallbackError, LeaseLost
from shade_worker.config import ConfigError, Settings
from shade_worker.llm import ProviderError
from shade_worker.models import JobDocumentSummary, JobEnvelope, JobMetadata, ProcessingOutput
from shade_worker.processors import DocumentError
from shade_worker.queue import RedisJobQueue
from shade_worker.runtime import EXIT_ABANDONED, JobRunner
from shade_worker.storage import StorageError

DONE = ProcessingOutput(artifacts=[], document=JobDocumentSummary(page_count=1), metadata=JobMetadata(engine="e", version="1", duration_ms=1))


def test_one_shot_fetches_matching_authenticated_envelope() -> None:
    seen = {}

    class Response:
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def read(self): return json.dumps({"jobId": "job-1", "protocolVersion": 2}).encode()

    def opener(request, timeout):
        seen["url"] = request.full_url
        seen["token"] = request.get_header("X-worker-token")
        return Response()

    callbacks = CallbackClient("https://api.example", "shared-secret", "worker", opener=opener)
    assert json.loads(callbacks.fetch_envelope("job-1"))["jobId"] == "job-1"
    assert seen == {"url": "https://api.example/api/internal/jobs/job-1/envelope", "token": "shared-secret"}


def test_job_id_cli_runs_exactly_one_loaded_job(monkeypatch, settings, storage) -> None:
    from shade_worker import __main__ as cli
    from shade_worker import runtime

    calls = []

    class Callbacks:
        def __init__(self, *_): pass
        def fetch_envelope(self, job_id):
            assert job_id == "job-1"
            return payload()

    class Runner:
        def __init__(self, *_, **__): pass
        def handle(self, value):
            calls.append(value)
            return "completed"

    monkeypatch.setattr(cli.Settings, "from_env", lambda *_: settings)
    monkeypatch.setattr(cli, "configure_logging", lambda *_: None)
    monkeypatch.setattr(cli, "CallbackClient", Callbacks)
    monkeypatch.setattr(cli, "create_storage", lambda *_: storage)
    monkeypatch.setattr(runtime, "JobRunner", Runner)
    assert cli.main(["--job-id", "job-1"]) == 0
    assert len(calls) == 1


def test_sigterm_asks_a_one_shot_worker_to_hand_its_job_back(monkeypatch, settings, storage) -> None:
    from shade_worker import __main__ as cli
    from shade_worker import runtime

    seen = []

    class Runner:
        def __init__(self, *_, stopping): self.stopping = stopping
        def handle(self, _):
            seen.append(self.stopping())
            signal.raise_signal(signal.SIGTERM)
            seen.append(self.stopping())
            return "failed"

    monkeypatch.setattr(cli.Settings, "from_env", lambda *_: settings)
    monkeypatch.setattr(cli, "configure_logging", lambda *_: None)
    monkeypatch.setattr(cli.CallbackClient, "fetch_envelope", lambda *_: payload())
    monkeypatch.setattr(cli, "create_storage", lambda *_: storage)
    monkeypatch.setattr(runtime, "JobRunner", Runner)
    before = signal.getsignal(signal.SIGTERM)
    try:
        assert cli.main(["--job-id", "job-1"]) == 0
    finally:
        signal.signal(signal.SIGTERM, before)
    assert seen == [False, True]


def http_error(status: int):
    def opener(request, timeout):
        opener.calls += 1
        raise urllib.error.HTTPError(request.full_url, status, "no", {}, io.BytesIO(b"{}"))
    opener.calls = 0
    return opener


@pytest.mark.parametrize(("status", "exit_code", "tries"), [(409, 0, 1), (404, 1, 1), (502, 1, 4)])
def test_a_repeated_delivery_ends_quietly_and_other_refusals_do_not(monkeypatch, settings, status, exit_code, tries) -> None:
    from shade_worker import __main__ as cli

    opener = http_error(status)
    monkeypatch.setattr(cli.Settings, "from_env", lambda *_: settings)
    monkeypatch.setattr(cli, "configure_logging", lambda *_: None)
    monkeypatch.setattr(cli, "CallbackClient", lambda *args: CallbackClient(*args, opener=opener, sleep=lambda _: None))
    monkeypatch.setattr(cli, "create_storage", lambda *_: pytest.fail("ran"))
    assert cli.main(["--job-id", "job-1"]) == exit_code
    assert opener.calls == tries


def runner(settings, storage, process, callbacks=None, **more) -> tuple[JobRunner, FakeCallbacks]:
    callbacks = callbacks or FakeCallbacks()
    return JobRunner(settings, storage, callbacks, process=process, **more), callbacks


def raising(error: Exception):
    def process(*_):
        raise error
    return process


def test_success(settings, storage) -> None:
    subject, api = runner(settings, storage, lambda *_: DONE)
    assert subject.handle(payload()) == "completed"
    assert api.named("complete") == [DONE] and not api.named("fail")


@pytest.mark.parametrize(("error", "code", "retryable"), [
    (DocumentError("CORRUPT_DOCUMENT", "bad"), "CORRUPT_DOCUMENT", False),
    (ProviderError("busy", retryable=True), "PROVIDER_ERROR", True),
    (StorageError("s3 at 10.0.0.1 down"), "STORAGE_ERROR", True),
    (MemoryError(), "PROCESSOR_ERROR", False),
    (RuntimeError("secret text from the document"), "PROCESSOR_ERROR", True),
])
def test_failures_are_reported_with_the_right_advice(settings, storage, error, code, retryable) -> None:
    subject, api = runner(settings, storage, raising(error))
    assert subject.handle(payload()) == "failed"
    [reported] = api.named("fail")
    assert (reported.code, reported.retryable) == (code, retryable)
    assert "secret" not in reported.model_dump_json() and "10.0.0.1" not in reported.model_dump_json()


def test_a_job_that_cannot_be_claimed_is_not_run(settings, storage) -> None:
    subject, api = runner(settings, storage, raising(AssertionError("ran")), FakeCallbacks(claim=False))
    assert subject.handle(payload()) == "skipped"
    assert not api.named("fail")


def test_cancelled_job_stops_and_reports_nothing(settings, storage) -> None:
    api = FakeCallbacks()

    def process(job, config, store, report):
        api.lease_lost = True
        for page in range(100):
            time.sleep(0.05)
            report("PARSING", page, None)
        raise AssertionError("not stopped")

    subject, _ = runner(settings, storage, process, api)
    assert subject.handle(payload()) == "abandoned"
    assert not api.named("complete") and not api.named("fail")


def test_heartbeats_while_native_code_blocks(settings, storage) -> None:
    subject, api = runner(settings, storage, lambda *_: time.sleep(1.6) or DONE)
    assert subject.handle(payload()) == "completed"
    assert api.named("heartbeat")


def test_timeout_reports_then_ends_the_process(settings, storage) -> None:
    exits: list[int] = []
    subject, api = runner(replace(settings, job_timeout_seconds=0), storage, lambda *_: time.sleep(0.8) or DONE, exit=exits.append)
    subject.handle(payload())
    assert exits[0] == EXIT_ABANDONED
    assert (api.named("fail")[0].code, api.named("fail")[0].retryable) == ("PROCESSOR_TIMEOUT", False)


def test_shutdown_returns_the_job_for_another_worker(settings, storage) -> None:
    exits: list[int] = []
    subject, api = runner(replace(settings, shutdown_grace_seconds=0.1), storage, lambda *_: time.sleep(0.9) or DONE, exit=exits.append, stopping=lambda: True)
    subject.handle(payload())
    assert exits and (api.named("fail")[0].code, api.named("fail")[0].retryable) == ("WORKER_SHUTDOWN", True)


@pytest.mark.parametrize("body", ["not json", "{}", json.dumps({**envelope(), "protocolVersion": 1})])
def test_malformed_payloads_are_set_aside(settings, storage, body) -> None:
    rejected: list[str] = []
    subject, api = runner(settings, storage, raising(AssertionError()), reject=lambda p, r: rejected.append(p))
    assert subject.handle(body) == "rejected" and rejected == [body] and api.calls == []


@pytest.mark.parametrize("operation", ["PARSE", "EXTRACT", "SPLIT", "CLASSIFY"])
def test_envelope_input_follows_the_operation(operation) -> None:
    parsed = JobEnvelope.model_validate(envelope(operation))
    assert type(parsed.input).__name__.lower().startswith(operation.lower())


def client(replies) -> tuple[CallbackClient, list]:
    sent: list = []

    def opener(request, timeout):
        sent.append(request)
        reply = replies[min(len(sent), len(replies)) - 1]
        if isinstance(reply, int):
            raise urllib.error.HTTPError(request.full_url, reply, "x", {}, io.BytesIO())
        return io.BytesIO(json.dumps(reply).encode())

    return CallbackClient("http://api.test/", "token", "w1", opener=opener, sleep=lambda s: None), sent


def test_callbacks_carry_the_attempt_and_retry_server_errors() -> None:
    subject, sent = client([503, {"claimed": True, "leaseSeconds": 60}])
    assert subject.start("job_1", 3) == 60 and len(sent) == 2
    assert sent[0].full_url == "http://api.test/api/internal/jobs/job_1/start"
    first_payload = json.loads(sent[0].data)
    second_payload = json.loads(sent[1].data)
    assert first_payload["workerId"].startswith("w1-")
    assert first_payload == second_payload
    assert first_payload["attempt"] == 3


def test_callbacks_distinguish_lost_leases_from_bad_requests() -> None:
    with pytest.raises(LeaseLost):
        client([409])[0].heartbeat("j", 1)
    subject, sent = client([400])
    with pytest.raises(CallbackError):
        subject.heartbeat("j", 1)
    assert len(sent) == 1


def test_queue_is_first_in_first_out_and_caps_rejects(settings) -> None:
    class Redis:
        def __init__(self) -> None:
            self.lists: dict[str, list[str]] = {}

        def lpush(self, key, value):
            self.lists.setdefault(key, []).insert(0, value)

        def brpop(self, keys, timeout):
            items = self.lists.get(keys[0])
            return (keys[0], items.pop()) if items else None

        def ltrim(self, key, start, end):
            self.lists[key] = self.lists[key][start : end + 1]

    redis = Redis()
    queue = RedisJobQueue(settings, redis)
    for item in ("one", "two"):
        redis.lpush(settings.job_queue, item)
    assert [queue.reserve(), queue.reserve(), queue.reserve()] == ["one", "two", None]
    queue.reject("bad", "why")
    assert json.loads(redis.lists["shade:jobs:rejected"][0]) == {"reason": "why", "payload": "bad"}


def test_settings() -> None:
    settings = Settings.from_env({"STORAGE_LOCAL_ROOT": "./.data/storage", "WORKER_CONCURRENCY": "3"})
    assert settings.concurrency == 3 and settings.storage_root.is_absolute()
    assert (settings.storage_root.parents[1] / "package.json").is_file()  # the repository, not the working directory
    for bad in ({"WORKER_CONCURRENCY": "many"}, {"LLM_PROVIDER": "x"}, {"STORAGE_DRIVER": "ftp"}, {"NODE_ENV": "production"}):
        with pytest.raises(ConfigError):
            Settings.from_env(bad)


def test_wire_format_matches_the_shared_contract() -> None:
    """Field names the API reads, spelled as TypeScript spells them."""
    source = (Path(__file__).resolve().parents[3] / "packages/shared/src/job-protocol.ts").read_text(encoding="utf8")
    for name in ("protocolVersion", "parseKey", "leaseSeconds", "scannedPages", "inputTokens", "durationMs"):
        assert name in source


def test_no_model_stage_begins_unless_the_api_has_recorded_it(settings, storage) -> None:
    class Unreachable(FakeCallbacks):
        def progress(self, job_id, attempt, stage, percent, message=None):
            raise CallbackError("down")

    reached: list[str] = []

    def process(job, config, store, report):
        report("PARSING", 10, None)
        reached.append("parsed")
        report("EXTRACTING", 50, None)
        reached.append("model")

    subject, api = runner(settings, storage, process, Unreachable())
    assert subject.handle(payload()) == "failed"
    assert reached == ["parsed"] and api.named("fail")[0].retryable
