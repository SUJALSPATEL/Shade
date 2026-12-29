"""Running one job, and running many.

``JobRunner`` takes a queued payload through claim, work and report. While it
works, a watchdog thread keeps the lease alive. The watchdog is also what stops
a job: native code cannot be interrupted from inside its own thread, so when a
job times out, or shutdown runs out of patience, the watchdog reports the
outcome and ends the *process*. ``Supervisor`` then starts a new one.

A job is only ever settled by the attempt that claimed it. The API refuses
reports from any other, so a worker that lost its lease can neither overwrite a
newer attempt's result nor complete a cancelled job.
"""

from __future__ import annotations

import logging
import multiprocessing
import os
import signal
import threading
import time
from collections.abc import Callable
from typing import Any

from pydantic import ValidationError

from .callbacks import CallbackClient, CallbackError, LeaseLost
from .config import Settings
from .logs import configure_logging
from .models import JobEnvelope, JobError, ProcessingOutput
from .processors import DocumentError, ProviderError, run
from .queue import JobQueueError, RedisJobQueue
from .storage import Storage, StorageError, create_storage

logger = logging.getLogger(__name__)

#: Exit status of a process that gave up on a job it could not interrupt.
EXIT_ABANDONED = 75

Processor = Callable[[JobEnvelope, Settings, Storage, Callable[[str, int, str | None], None]], ProcessingOutput]


class _Watchdog(threading.Thread):
    def __init__(self, runner: JobRunner, envelope: JobEnvelope, lease_seconds: int) -> None:
        super().__init__(name="watchdog", daemon=True)
        self.lost = threading.Event()
        self._done = threading.Event()
        #: Held while settling the job, so exactly one side reports an outcome.
        self.settling = threading.Lock()
        self._runner = runner
        self._envelope = envelope
        self._interval = max(1.0, lease_seconds / 3)

    def finish(self) -> None:
        self._done.set()

    def run(self) -> None:
        runner, settings = self._runner, self._runner.settings
        deadline = time.monotonic() + settings.job_timeout_seconds
        next_beat = time.monotonic() + self._interval
        stop_by: float | None = None
        while not self._done.wait(0.25):
            now = time.monotonic()
            if now >= deadline:
                self._abandon("PROCESSOR_TIMEOUT", f"Processing took longer than {settings.job_timeout_seconds} seconds.", retryable=False)
            if runner.stopping():
                stop_by = stop_by or now + settings.shutdown_grace_seconds
                if now >= stop_by:
                    self._abandon("WORKER_SHUTDOWN", "The worker was stopped before the job finished.", retryable=True)
            if now >= next_beat and not self.lost.is_set():
                next_beat = now + self._interval
                try:
                    runner.callbacks.heartbeat(self._envelope.job_id, self._envelope.attempt)
                except LeaseLost:
                    self.lost.set()
                except CallbackError as exc:
                    logger.warning("job.heartbeat_failed", extra={"job_id": self._envelope.job_id, "reason": str(exc)})

    def _abandon(self, code: Any, message: str, *, retryable: bool) -> None:
        if not self.settling.acquire(blocking=False):
            return  # the job finished at the last moment and is reporting itself
        if not self._done.is_set():
            self._runner.report_failure(self._envelope, JobError(code=code, message=message, retryable=retryable))
            self._runner.exit(EXIT_ABANDONED)
        self.settling.release()


class JobRunner:
    def __init__(
        self, settings: Settings, storage: Storage, callbacks: CallbackClient, *,
        process: Processor = run, stopping: Callable[[], bool] = lambda: False, exit: Callable[[int], None] = os._exit,
        reject: Callable[[str, str], None] = lambda payload, reason: None,
    ) -> None:
        self.settings = settings
        self.storage = storage
        self.callbacks = callbacks
        self.stopping = stopping
        self.exit = exit
        self._process = process
        self._reject = reject

    def handle(self, payload: str) -> str:
        """Run one payload to an outcome, which is returned for logs and tests."""
        try:
            envelope = JobEnvelope.model_validate_json(payload)
        except ValidationError as exc:
            reason = "; ".join(f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in exc.errors()[:5])
            logger.error("job.rejected", extra={"reason": reason})
            self._reject(payload, reason)
            return "rejected"

        context = {
            "job_id": envelope.job_id, "document_id": envelope.document_id,
            "operation": envelope.operation, "attempt": envelope.attempt,
        }
        try:
            lease = self.callbacks.start(envelope.job_id, envelope.attempt)
        except LeaseLost:
            lease = None
        except CallbackError as exc:
            # Still QUEUED as far as the API knows, so it will be dispatched again.
            logger.error("job.claim_failed", extra={**context, "reason": str(exc)})
            return "unclaimed"
        if lease is None:
            logger.info("job.skipped", extra=context)
            return "skipped"

        logger.info("job.started", extra=context)
        started = time.monotonic()
        watchdog = _Watchdog(self, envelope, lease)
        watchdog.start()
        output: ProcessingOutput | None = None
        error: JobError | None = None
        try:
            output = self._process(envelope, self.settings, self.storage, self._reporter(envelope, watchdog))
        except LeaseLost:
            watchdog.lost.set()
        except DocumentError as exc:
            error = JobError(code=exc.code, message=str(exc), retryable=False)
        except ProviderError as exc:
            error = JobError(code=exc.code, message=str(exc), retryable=exc.retryable)
        except StorageError as exc:
            logger.warning("job.storage_error", extra={**context, "reason": str(exc)})
            error = JobError(code="STORAGE_ERROR", message="The file store is unavailable.", retryable=True)
        except MemoryError:
            error = JobError(code="PROCESSOR_ERROR", message="This document needs more memory than the worker has.", retryable=False)
        except Exception as exc:  # noqa: BLE001 - one bad document must not stop the worker
            logger.exception("job.crashed", extra=context)
            error = JobError(code="PROCESSOR_ERROR", message="Something went wrong while processing this document.", retryable=True, detail=type(exc).__name__)

        with watchdog.settling:
            watchdog.finish()
            outcome = self._settle(envelope, output, error, watchdog.lost.is_set())
        fields = {**context, "outcome": outcome, "duration_ms": int((time.monotonic() - started) * 1000)}
        if error is not None:
            fields |= {"error_code": error.code, "retryable": error.retryable}
        if output is not None:
            fields |= {"pages": output.document.page_count, "engine": output.metadata.engine, **output.metrics.model_dump(exclude_none=True)}
        logger.info("job.finished", extra=fields)
        return outcome

    def _reporter(self, envelope: JobEnvelope, watchdog: _Watchdog) -> Callable[[str, int, str | None], None]:
        state = {"stage": "", "percent": 0, "sent": 0.0}

        def report(stage: str, percent: int, message: str | None = None) -> None:
            if watchdog.lost.is_set():
                raise LeaseLost("lease lost")
            percent = max(state["percent"], percent)
            now = time.monotonic()
            # Every new stage, but at most one page update a second.
            if stage == state["stage"] and now - state["sent"] < 1.0:
                return
            entered = stage != state["stage"]
            state.update(stage=stage, percent=percent, sent=now)
            try:
                self.callbacks.progress(envelope.job_id, envelope.attempt, stage, percent, message)
            except CallbackError as exc:
                logger.warning("job.progress_failed", extra={"job_id": envelope.job_id, "reason": str(exc)})
                # The API budgets retries by whether this stage was reached, so
                # no model may be called until it knows.
                if entered and stage == "EXTRACTING":
                    raise

        return report

    def _settle(self, envelope: JobEnvelope, output: ProcessingOutput | None, error: JobError | None, lost: bool) -> str:
        if lost:
            return "abandoned"
        try:
            if output is not None:
                self.callbacks.complete(envelope.job_id, envelope.attempt, output)
                return "completed"
        except LeaseLost:
            return "abandoned"
        except CallbackError as exc:
            # The artifacts are stored; the lease expires and another attempt reports.
            logger.error("job.report_failed", extra={"job_id": envelope.job_id, "reason": str(exc)})
            return "unreported"
        assert error is not None
        return "failed" if self.report_failure(envelope, error) else "unreported"

    def report_failure(self, envelope: JobEnvelope, error: JobError) -> bool:
        try:
            self.callbacks.fail(envelope.job_id, envelope.attempt, error)
            return True
        except LeaseLost:
            return True
        except CallbackError as exc:
            logger.error("job.report_failed", extra={"job_id": envelope.job_id, "reason": str(exc)})
            return False


def build_runner(settings: Settings, queue: RedisJobQueue | None, stopping: Callable[[], bool] = lambda: False) -> JobRunner:
    def reject(payload: str, reason: str) -> None:
        try:
            if queue is not None:
                queue.reject(payload, reason)
        except JobQueueError as exc:
            logger.error("queue.reject_failed", extra={"reason": str(exc)})

    # Each consumer process needs a distinct lease identity. Reusing the
    # supervisor id let duplicate deliveries claim the same active attempt.
    callbacks = CallbackClient(settings.api_url, settings.worker_token, f"{settings.worker_id}-{os.getpid()}")
    return JobRunner(settings, create_storage(settings), callbacks, stopping=stopping, reject=reject)


def consume(settings: Settings, stop: Any, *, once: bool = False) -> None:
    """Take jobs until told to stop. The body of each consumer process."""
    parent = multiprocessing.parent_process()

    def stopping() -> bool:
        return stop.is_set() or (parent is not None and not parent.is_alive())

    queue = RedisJobQueue(settings)
    runner = build_runner(settings, queue, stopping)
    failures = 0
    while not stopping():
        try:
            payload = queue.reserve()
            failures = 0
        except JobQueueError as exc:
            failures += 1
            logger.error("queue.unavailable", extra={"reason": str(exc)})
            time.sleep(min(30.0, 2.0**failures))
            continue
        if payload is not None:
            runner.handle(payload)
        if once:
            return


def _child(settings: Settings, stop: Any) -> None:
    # A terminal's Ctrl-C reaches every process; only the supervisor acts on it.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
    configure_logging(settings.log_level)
    consume(settings, stop)


class Supervisor:
    """Keeps ``concurrency`` consumer processes running."""

    def __init__(self, settings: Settings, target: Callable[..., None] = _child) -> None:
        self.settings = settings
        self._target = target
        self._context = multiprocessing.get_context("spawn")
        self.stop = self._context.Event()

    def run(self) -> int:
        for name in ("SIGINT", "SIGTERM"):
            signal.signal(getattr(signal, name), lambda *_: self.stop.set())
        logger.info("worker.started", extra={"worker_id": self.settings.worker_id, "concurrency": self.settings.concurrency})
        children = [self._spawn() for _ in range(self.settings.concurrency)]
        born = [time.monotonic()] * len(children)
        while not self.stop.wait(0.5):
            for slot, child in enumerate(children):
                if child.is_alive() or time.monotonic() - born[slot] < 2.0:
                    continue  # a process that dies at once is retried slowly
                logger.warning("worker.respawned", extra={"exit_code": child.exitcode})
                children[slot], born[slot] = self._spawn(), time.monotonic()
        logger.info("worker.stopping", extra={"worker_id": self.settings.worker_id})
        limit = time.monotonic() + self.settings.shutdown_grace_seconds + self.settings.poll_timeout_seconds
        for child in children:
            child.join(max(0.0, limit - time.monotonic()))
            if child.is_alive():
                child.kill()
        return 0

    def _spawn(self) -> Any:
        child = self._context.Process(target=self._target, args=(self.settings, self.stop), daemon=False)
        child.start()
        return child
