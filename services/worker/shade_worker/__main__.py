"""``python -m shade_worker``: consume jobs, or run a single one."""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import threading

from . import __version__
from .callbacks import CallbackClient, CallbackError, LeaseLost
from .config import ConfigError, Settings
from .logs import configure_logging
from .queue import JobQueueError, RedisJobQueue
from .runtime import Supervisor, build_runner, consume
from .storage import StorageError, create_storage

logger = logging.getLogger("shade_worker")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="shade_worker", description="Shade document-processing worker.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="take at most one job from the queue, then exit")
    mode.add_argument("--job-id", help="load and process one durable API job, then exit")
    mode.add_argument("--stdin", action="store_true", help="run the job envelope given on standard input (no Redis)")
    mode.add_argument("--check", action="store_true", help="check configuration, Redis and storage, then exit")
    parser.add_argument("--version", action="version", version=f"shade-worker {__version__}")
    args = parser.parse_args(argv)

    try:
        settings = Settings.from_env()
    except ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2
    configure_logging(settings.log_level)

    if args.check:
        return _check(settings)
    if args.stdin:
        outcome = build_runner(settings, None).handle(sys.stdin.buffer.read().decode())
        return 0 if outcome in ("completed", "failed", "skipped", "abandoned") else 1
    if args.job_id:
        callbacks = CallbackClient(settings.api_url, settings.worker_token, settings.worker_id)
        try:
            payload = callbacks.fetch_envelope(args.job_id)
        except LeaseLost:
            # A second delivery of a job that is running or done. Nothing is wrong.
            logger.info("job.skipped", extra={"job_id": args.job_id})
            return 0
        except CallbackError as exc:
            logger.error("job.load_failed", extra={"job_id": args.job_id, "reason": str(exc)})
            return 1
        from .runtime import JobRunner
        stop = threading.Event()
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        outcome = JobRunner(settings, create_storage(settings), callbacks, stopping=stop.is_set).handle(payload)
        return 0 if outcome in ("completed", "failed", "skipped", "abandoned") else 1
    if args.once:
        consume(settings, threading.Event(), once=True)
        return 0
    return Supervisor(settings).run()


def _check(settings: Settings) -> int:
    try:
        RedisJobQueue(settings).ping()
        create_storage(settings)
    except (JobQueueError, StorageError) as exc:
        logger.error("check.failed", extra={"reason": str(exc)})
        return 1
    logger.info("check.passed", extra={"queue": settings.job_queue, "storage": settings.storage_driver, "llm": settings.llm_provider or "none"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
