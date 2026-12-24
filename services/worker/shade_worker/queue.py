"""The Redis job list.

Redis only *delivers* jobs; PostgreSQL, behind the API, is the record of them.
That is why a plain blocking pop is safe: if this process dies right after the
pop, the job's row is still QUEUED and the API's sweep dispatches it again. It
also means there is no per-worker in-flight list to orphan.
"""

from __future__ import annotations

import json
from typing import Any

from .config import Settings


class JobQueueError(RuntimeError):
    pass


class RedisJobQueue:
    #: Rejected payloads kept for an operator to look at.
    MAX_REJECTED = 1000

    def __init__(self, settings: Settings, client: Any | None = None) -> None:
        self.settings = settings
        self._client = client

    @property
    def client(self) -> Any:
        if self._client is None:
            import redis

            self._client = redis.Redis.from_url(
                self.settings.redis_url, decode_responses=True, health_check_interval=30,
                socket_connect_timeout=5, socket_timeout=self.settings.poll_timeout_seconds + 10,
            )
        return self._client

    def reserve(self) -> str | None:
        """Oldest payload, or None after the poll timeout. The API pushes left."""
        try:
            found = self.client.brpop([self.settings.job_queue], timeout=self.settings.poll_timeout_seconds)
        except Exception as exc:  # noqa: BLE001 - driver-specific error taxonomy
            raise JobQueueError(str(exc)) from exc
        return found[1] if found else None

    def reject(self, payload: str, reason: str) -> None:
        """Keep a payload that cannot be tied to a job, so it can be examined."""
        try:
            key = self.settings.dead_letter_queue
            self.client.lpush(key, json.dumps({"reason": reason, "payload": payload[:20_000]}))
            self.client.ltrim(key, 0, self.MAX_REJECTED - 1)
        except Exception as exc:  # noqa: BLE001
            raise JobQueueError(str(exc)) from exc

    def ping(self) -> None:
        try:
            self.client.ping()
        except Exception as exc:  # noqa: BLE001
            raise JobQueueError(f"cannot reach Redis: {exc}") from exc

    def close(self) -> None:
        if self._client is not None:
            self._client.close()
            self._client = None
