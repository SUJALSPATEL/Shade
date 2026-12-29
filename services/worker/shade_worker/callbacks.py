"""HTTP reports to the API's internal endpoints.

The destination and token come from this worker's own configuration, never from
the queue: otherwise anyone able to push a job could have the token sent to a
server of their choosing.
"""

from __future__ import annotations

import json
import logging
import random
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any
from uuid import uuid4

from .models import JobError, ProcessingOutput, to_wire

logger = logging.getLogger(__name__)

ATTEMPTS = 4
TIMEOUT_SECONDS = 15.0


class CallbackError(RuntimeError):
    """The API could not be reached or refused the report."""


class LeaseLost(RuntimeError):
    """This attempt no longer owns the job: cancelled, timed out or superseded."""


class CallbackClient:
    def __init__(
        self, api_url: str, token: str, worker_id: str,
        *, opener: Callable[..., Any] | None = None, sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.api_url = api_url.rstrip("/")
        self.token = token
        self.worker_id = worker_id
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep

    def fetch_envelope(self, job_id: str) -> str:
        """Load a one-shot job envelope from the authenticated API."""
        request = urllib.request.Request(
            f"{self.api_url}/api/internal/jobs/{job_id}/envelope", method="GET",
            headers={"X-Worker-Token": self.token},
        )
        try:
            with self._open(request, timeout=TIMEOUT_SECONDS) as response:
                raw = response.read()
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise CallbackError(f"Could not load job envelope: {exc}") from exc
        try:
            value = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise CallbackError("Job envelope response was malformed JSON") from exc
        if not isinstance(value, dict) or value.get("jobId") != job_id:
            raise CallbackError("Job envelope response did not match the requested job")
        return json.dumps(value)

    def start(self, job_id: str, attempt: int) -> int | None:
        """Claim the job. Returns the lease in seconds, or None if not ours to run."""
        # One lease identity per delivery. HTTP retries inside _post reuse this
        # identity, while a duplicate queue message gets a distinct one.
        reply = self._post(job_id, "start", attempt, {"workerId": f"{self.worker_id}-{uuid4().hex}"})
        return int(reply["leaseSeconds"]) if reply.get("claimed") else None

    def progress(self, job_id: str, attempt: int, stage: str, percent: int, message: str | None = None) -> None:
        self._post(job_id, "progress", attempt, {"stage": stage, "progress": percent, "message": message}, attempts=2)

    def heartbeat(self, job_id: str, attempt: int) -> None:
        self._post(job_id, "heartbeat", attempt, {}, attempts=1)

    def complete(self, job_id: str, attempt: int, output: ProcessingOutput) -> None:
        self._post(job_id, "complete", attempt, to_wire(output))

    def fail(self, job_id: str, attempt: int, error: JobError) -> None:
        self._post(job_id, "fail", attempt, {"error": to_wire(error)})

    def _post(self, job_id: str, action: str, attempt: int, payload: dict[str, Any], *, attempts: int = ATTEMPTS) -> dict[str, Any]:
        body = json.dumps({**payload, "attempt": attempt}).encode()
        last: Exception | None = None
        for number in range(attempts):
            if number:
                self._sleep(min(8.0, 0.5 * 2**number) * random.uniform(0.7, 1.3))
            request = urllib.request.Request(  # noqa: S310 - operator-configured URL
                f"{self.api_url}/api/internal/jobs/{job_id}/{action}", data=body, method="POST",
                headers={"Content-Type": "application/json", "X-Worker-Token": self.token},
            )
            try:
                with self._open(request, timeout=TIMEOUT_SECONDS) as response:
                    raw = response.read()
                try:
                    reply = json.loads(raw) if raw else {}
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    last = CallbackError(f"{action} returned malformed JSON: {type(exc).__name__}")
                    continue
                if not isinstance(reply, dict):
                    last = CallbackError(f"{action} returned an invalid response shape")
                    continue
                return reply
            except urllib.error.HTTPError as exc:
                if exc.code == 409:
                    raise LeaseLost(f"{action} refused: this attempt no longer owns {job_id}") from exc
                if exc.code < 500 and exc.code not in (408, 425, 429):
                    raise CallbackError(f"{action} rejected with HTTP {exc.code}") from exc
                last = exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                last = exc
            logger.warning("callback.retry action=%s job_id=%s try=%d error=%s", action, job_id, number + 1, last)
        raise CallbackError(f"{action} failed after {attempts} attempts: {last}")
