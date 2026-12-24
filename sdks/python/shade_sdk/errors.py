"""What can go wrong, one class per thing a caller would handle differently."""

from __future__ import annotations

from typing import Any


class ShadeError(Exception):
    """The API refused a request, or could not be reached (``status`` 0)."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 0,
        code: str = "NETWORK_ERROR",
        details: dict[str, str] | None = None,
        request_id: str | None = None,
    ) -> None:
        super().__init__("\n".join([message, *(f"  {field}: {problem}" for field, problem in (details or {}).items())]))
        self.status = status
        self.code = code
        self.details = details or {}
        self.request_id = request_id


class JobFailedError(Exception):
    """The job ran and did not complete. ``job["error"]`` says why."""

    def __init__(self, job: dict[str, Any]) -> None:
        self.job = job
        self.code: str | None = (job.get("error") or {}).get("code")
        cancelled = job["status"] == "CANCELLED"
        super().__init__("The job was cancelled." if cancelled else (job.get("error") or {}).get("message", "The job failed."))


class WaitTimeoutError(TimeoutError):
    """Waiting took longer than ``timeout``. The job may still finish."""

    def __init__(self, job: dict[str, Any]) -> None:
        self.job = job
        super().__init__(f"Job {job['id']} is still {job['status'].lower()}. Call wait({job['id']!r}) to keep waiting.")
