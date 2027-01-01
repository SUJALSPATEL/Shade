"""The Modal wrapper, run locally. Nothing here contacts Modal."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
import urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import modal
import modal_app
import pytest
from shade_worker import callbacks

SETTINGS = {
    "API_PUBLIC_URL": "http://127.0.0.1:9", "WORKER_SHARED_TOKEN": "shared-secret",
    "S3_ENDPOINT": "http://127.0.0.1:9", "S3_BUCKET": "b", "S3_REGION": "auto",
    "S3_ACCESS_KEY_ID": "id", "S3_SECRET_ACCESS_KEY": "very-secret-key",
}


@pytest.fixture(autouse=True)
def configured(monkeypatch):
    monkeypatch.delenv("API_INTERNAL_URL", raising=False)
    for name, value in SETTINGS.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(callbacks.time, "sleep", lambda _: None)


@pytest.fixture
def recoveries(monkeypatch):
    asked: list[int] = []
    monkeypatch.setattr(modal_app.recover_after, "spawn", asked.append)
    return asked


class FakeWorker:
    """Stands in for the child process."""

    def __init__(self, status: int = 0, interrupt: BaseException | None = None, hangs: bool = False) -> None:
        self.status, self.interrupt, self.hangs = status, interrupt, hangs
        self.command: list[str] = []
        self.events: list[str] = []

    def __call__(self, command, cwd):
        self.command = command
        assert (Path(cwd) / "shade_worker").is_dir()
        return self

    def wait(self, timeout=None):
        if self.interrupt:
            error, self.interrupt = self.interrupt, None
            raise error
        if self.hangs and timeout is not None:
            raise subprocess.TimeoutExpired("worker", timeout)
        return self.status

    def terminate(self): self.events.append("terminate")
    def kill(self): self.events.append("kill")


def use(monkeypatch, worker: FakeWorker) -> FakeWorker:
    monkeypatch.setattr(modal_app.subprocess, "Popen", worker)
    return worker


def test_run_job_runs_the_one_shot_worker_with_that_job(monkeypatch, recoveries) -> None:
    worker = use(monkeypatch, FakeWorker())
    modal_app.run_job.local("job_abc123")
    assert worker.command == [sys.executable, "-m", "shade_worker", "--job-id", "job_abc123"]
    assert recoveries == []


@pytest.mark.parametrize("status", [1, 75, -11])
def test_a_failed_worker_is_a_failed_call_and_is_recovered(monkeypatch, recoveries, status) -> None:
    use(monkeypatch, FakeWorker(status))
    with pytest.raises(RuntimeError, match=f"job_1 ended with status {status}"):
        modal_app.run_job.local("job_1")
    assert recoveries == [modal_app.CRASH_RECOVERY_SECONDS]


def test_the_failure_stays_visible_when_recovery_cannot_be_scheduled(monkeypatch) -> None:
    use(monkeypatch, FakeWorker(1))

    def down(_):
        raise ConnectionError("modal is down")

    monkeypatch.setattr(modal_app.recover_after, "spawn", down)
    with pytest.raises(RuntimeError, match="ended with status 1"):
        modal_app.run_job.local("job_1")


def test_stopping_the_container_lets_the_worker_hand_its_job_back(monkeypatch, recoveries) -> None:
    worker = use(monkeypatch, FakeWorker(interrupt=KeyboardInterrupt()))
    with pytest.raises(KeyboardInterrupt):
        modal_app.run_job.local("job_1")
    assert worker.events == ["terminate"]


def test_a_worker_that_ignores_the_stop_is_killed(monkeypatch, recoveries) -> None:
    worker = use(monkeypatch, FakeWorker(interrupt=KeyboardInterrupt(), hangs=True))
    with pytest.raises(KeyboardInterrupt):
        modal_app.run_job.local("job_1")
    assert worker.events == ["terminate", "kill"]


@pytest.mark.parametrize("job_id", ["", "--help=1", "a b", "../x", "x" * 65])
def test_only_job_ids_reach_the_command_line(monkeypatch, job_id) -> None:
    monkeypatch.setattr(modal_app.subprocess, "Popen", lambda *_, **__: pytest.fail("started"))
    with pytest.raises(ValueError, match="not a Shade job id"):
        modal_app.run_job.local(job_id)


@pytest.mark.parametrize("call", [
    lambda: modal_app.run_job.local("job_1"), lambda: modal_app.recover_after.local(0), modal_app.hourly_maintenance.local,
])
def test_missing_settings_are_named_before_any_work(monkeypatch, call) -> None:
    monkeypatch.delenv("S3_BUCKET")
    monkeypatch.setenv("WORKER_SHARED_TOKEN", "")
    monkeypatch.setattr(modal_app.subprocess, "Popen", lambda *_, **__: pytest.fail("started"))
    with pytest.raises(RuntimeError) as caught:
        call()
    assert "WORKER_SHARED_TOKEN, S3_BUCKET" in str(caught.value)
    assert "very-secret-key" not in str(caught.value)


@pytest.mark.parametrize(("asked", "slept"), [(0, 0), (30, 30), (900, 900), (901, 900), (10**9, 900)])
def test_the_recovery_delay_is_capped(monkeypatch, asked, slept) -> None:
    events: list[object] = []
    monkeypatch.setattr(modal_app, "time", type("T", (), {"sleep": staticmethod(events.append)}))
    monkeypatch.setattr(modal_app, "maintenance_tick", lambda: events.append("tick"))
    modal_app.recover_after.local(asked)
    assert events == [slept, "tick"]


@pytest.mark.parametrize("asked", [-1, 1.5, "30", None, True])
def test_a_senseless_delay_is_refused(monkeypatch, asked) -> None:
    monkeypatch.setattr(modal_app, "maintenance_tick", lambda: pytest.fail("called"))
    with pytest.raises(ValueError):
        modal_app.recover_after.local(asked)


class Api:
    """A local API that answers with the given statuses in turn."""

    def __init__(self, *statuses: int) -> None:
        self.requests: list[tuple[str, str, str | None, bytes]] = []
        remaining = list(statuses)
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                outer.requests.append((self.command, self.path, self.headers["x-worker-token"], body))
                self.send_response(remaining.pop(0) if len(remaining) > 1 else remaining[0])
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *_): pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def __enter__(self): return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()

    @property
    def url(self): return f"http://127.0.0.1:{self.server.server_port}"


@pytest.fixture
def no_wait(monkeypatch):
    real = callbacks.CallbackClient.__init__
    monkeypatch.setattr(callbacks.CallbackClient, "__init__", lambda self, *a, **k: real(self, *a, **{**k, "sleep": lambda _: None}))


@pytest.mark.parametrize("call", [lambda: modal_app.recover_after.local(0), modal_app.hourly_maintenance.local])
def test_maintenance_is_called_with_the_shared_token(monkeypatch, no_wait, call) -> None:
    with Api(200) as api:
        monkeypatch.setenv("API_PUBLIC_URL", api.url + "/")
        call()
    assert api.requests == [("POST", "/api/internal/maintenance/tick", "shared-secret", b"{}")]


def test_an_api_that_is_waking_up_is_tried_again(monkeypatch, no_wait) -> None:
    with Api(502, 503, 200) as api:
        monkeypatch.setenv("API_PUBLIC_URL", api.url)
        modal_app.hourly_maintenance.local()
    assert len(api.requests) == 3


@pytest.mark.parametrize(("status", "tries"), [(503, modal_app.TICK_ATTEMPTS), (401, 1)])
def test_maintenance_that_never_works_fails_the_call(monkeypatch, no_wait, status, tries) -> None:
    with Api(status) as api:
        monkeypatch.setenv("API_PUBLIC_URL", api.url)
        with pytest.raises(callbacks.CallbackError) as caught:
            modal_app.hourly_maintenance.local()
    assert len(api.requests) == tries
    assert "shared-secret" not in str(caught.value)


def test_maintenance_gives_up_before_modal_would_stop_it(no_wait) -> None:
    worst_waits = sum(min(8.0, 0.5 * 2**n) * 1.3 for n in range(1, modal_app.TICK_ATTEMPTS))
    assert modal_app.TICK_ATTEMPTS * modal_app.TICK_TIMEOUT_SECONDS + worst_waits < modal_app.TICK_BUDGET_SECONDS

    def slow(request, timeout):
        assert timeout == modal_app.TICK_TIMEOUT_SECONDS
        raise urllib.error.URLError(TimeoutError("timed out"))

    client = callbacks.CallbackClient("http://api", "t", "w", opener=slow, sleep=lambda _: None)
    with pytest.raises(callbacks.CallbackError, match="timed out"):
        client.maintenance_tick(attempts=2, timeout=modal_app.TICK_TIMEOUT_SECONDS)


def test_the_app_loads_in_the_container_where_only_this_file_is_mounted(tmp_path) -> None:
    shutil.copy(modal_app.__file__, tmp_path)
    env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", *SETTINGS)}
    done = subprocess.run(
        [sys.executable, "-c", "import modal_app; print(modal_app.app.name, callable(modal_app.run_job.local))"],
        cwd=tmp_path, env={**env, "MODAL_IS_REMOTE": "1"}, capture_output=True, text=True, timeout=60,
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout.split() == ["shade-worker", "True"]


def test_the_agreed_names_resources_and_schedule(monkeypatch) -> None:
    """Re-run the module with a recording App, since Modal keeps no public copy of these."""
    recorded: dict[str, dict] = {}

    class Recorder:
        def __init__(self, name):
            assert name == "shade-worker"

        def function(self, **options):
            def keep(function):
                recorded[function.__name__] = options
                return function
            return keep

    monkeypatch.setattr(modal, "App", Recorder)
    monkeypatch.setattr(modal, "Cron", lambda cron, timezone: (cron, timezone))
    source = Path(modal_app.__file__)
    exec(compile(source.read_text(encoding="utf-8"), str(source), "exec"), {"__name__": "copy", "__file__": str(source)})
    assert set(recorded) == {"run_job", "recover_after", "hourly_maintenance"}
    job = recorded["run_job"]
    assert {k: job[k] for k in ("cpu", "memory", "timeout", "retries", "min_containers", "max_containers")} == {
        "cpu": 1.0, "memory": 4096, "timeout": 1200, "retries": 0, "min_containers": 0, "max_containers": 3,
    }
    for name in ("recover_after", "hourly_maintenance"):
        assert (recorded[name]["cpu"], recorded[name]["memory"], recorded[name]["retries"]) == (0.125, 128, 0)
    assert recorded["recover_after"]["timeout"] > 900
    assert recorded["hourly_maintenance"]["schedule"] == ("0 * * * *", "UTC")
