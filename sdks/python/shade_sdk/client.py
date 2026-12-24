"""The Shade client."""

from __future__ import annotations

import os
import random
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol, Union
from urllib.parse import quote, urljoin

import requests

from .errors import JobFailedError, ShadeError, WaitTimeoutError

Json = dict[str, Any]
Profile = Literal["standard", "agent", "compact", "full"]
#: A path, or bytes with a file name.
File = Union[str, "os.PathLike[str]", tuple[str, bytes]]
OnProgress = Callable[[Json], None]


class PydanticModel(Protocol):
    @classmethod
    def model_json_schema(cls) -> Json: ...


#: A Pydantic model class, a JSON Schema, or a list of Shade fields.
Schema = Union[type[PydanticModel], Mapping[str, Any], Sequence[Mapping[str, Any]]]


@dataclass(frozen=True)
class Completed:
    """A finished job. ``result`` is the JSON the API documents for the operation."""

    document_id: str
    job_id: str
    result: Json


class Shade:
    """Talks to one Shade server. Use it as a context manager, or call ``close()``."""

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        *,
        max_retries: int = 3,
        request_timeout: float = 60.0,
    ) -> None:
        self._api_key = api_key or os.environ.get("SHADE_API_KEY")
        self.base_url = (base_url or os.environ.get("SHADE_BASE_URL") or "http://localhost:4000").rstrip("/")
        self._max_retries = max_retries
        self._timeout = request_timeout
        self._session = requests.Session()
        # With no auth set, requests would let a matching .netrc entry replace the API key.
        self._session.auth = lambda request: request

    def __enter__(self) -> Shade:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._session.close()

    # Operations

    def parse(
        self,
        file: File,
        *,
        project_id: str | None = None,
        extract_images: bool = True,
        keep_furniture: bool = False,
        timeout: float = 900,
        on_progress: OnProgress | None = None,
    ) -> Completed:
        """Upload and parse a PDF. Read the Markdown with ``markdown(document_id)``."""
        inputs = {"parseInput": {"extractImages": extract_images, "keepFurniture": keep_furniture}}
        document_id, job = self._create(file, "PARSE", inputs, project_id)
        return self._finish(document_id, job, timeout, on_progress)

    def extract(
        self,
        schema: Schema,
        *,
        file: File | None = None,
        document_id: str | None = None,
        name: str | None = None,
        timeout: float = 900,
        on_progress: OnProgress | None = None,
    ) -> Completed:
        """Read the values a schema describes, each with the passage it came from.

        ``result["data"]`` holds the values. One that could not be confirmed is
        ``None``, so validate it with an optional field if you use Pydantic.
        """
        body: Json = {"schemaName": name} if name else {}
        if isinstance(schema, type):
            body |= {"jsonSchema": schema.model_json_schema(), "schemaName": name or schema.__name__}
        elif isinstance(schema, Mapping):
            body["jsonSchema"] = dict(schema)
        else:
            body["fields"] = [dict(field) for field in schema]
        return self._run("EXTRACT", {"extractInput": body}, file, document_id, timeout, on_progress)

    def classify(
        self,
        classes: Mapping[str, str | None] | Sequence[str],
        *,
        file: File | None = None,
        document_id: str | None = None,
        timeout: float = 900,
        on_progress: OnProgress | None = None,
    ) -> Completed:
        """Decide which class a document belongs to. Map names to descriptions, or list names."""
        named = classes if isinstance(classes, Mapping) else dict.fromkeys(classes)
        body = {"classes": [{"name": key, "description": value} for key, value in named.items()]}
        return self._run("CLASSIFY", {"classifyInput": body}, file, document_id, timeout, on_progress)

    def search(self, document_id: str, query: str, *, limit: int = 8) -> list[Json]:
        """Find the passages of a parsed document that match a description, best first."""
        body = {"documentId": document_id, "query": query, "limit": limit}
        return self._json("POST", "/api/split", body=body, repeatable=True)["matches"]

    # Documents

    def documents(self, *, project_id: str | None = None, limit: int = 50, cursor: str | None = None) -> Json:
        """One page of documents, newest first, as ``{"data": [...], "nextCursor": ...}``."""
        return self._json("GET", "/api/documents", params={"projectId": project_id, "limit": limit, "cursor": cursor})

    def document(self, document_id: str) -> Json:
        return self._json("GET", _path(document_id))

    def delete(self, document_id: str) -> None:
        self._request("DELETE", _path(document_id))

    def markdown(self, document_id: str, profile: Profile = "standard") -> str:
        response = self._request("GET", _path(document_id, "markdown"), params={"profile": profile}, accept="text/markdown")
        return response.content.decode("utf-8")

    def chunks(self, document_id: str, *, page: int | None = None, type: str | None = None) -> list[Json]:
        return self._json("GET", _path(document_id, "chunks"), params={"page": page, "type": type})["chunks"]

    def sections(self, document_id: str) -> list[Json]:
        return self._json("GET", _path(document_id, "sections"))["sections"]

    def section(self, document_id: str, section_id: str) -> str:
        """One section, including its subsections, as Markdown."""
        return self._json("GET", _path(document_id, "sections", section_id))["markdown"]

    def asset(self, document_id: str, name: str) -> bytes:
        """A figure named in ``result["assets"]``."""
        return self._request("GET", _path(document_id, "assets", name), accept="*/*").content

    def page_image(self, document_id: str, name: str) -> bytes:
        """A page image named in ``result["pages"]``."""
        return self._request("GET", _path(document_id, "pages", name), accept="*/*").content

    # Jobs

    def job(self, job_id: str, *, result: bool = True) -> Json:
        """``{"job": ..., "document": ..., "result": ...}``. The result is ``None`` until it completes."""
        return self._json("GET", f"/api/jobs/{quote(job_id, safe='')}", params={"result": str(result).lower()})

    def cancel(self, job_id: str) -> Json:
        return self._json("POST", f"/api/jobs/{quote(job_id, safe='')}/cancel")["job"]

    def retry(self, job_id: str) -> Json:
        return self._json("POST", f"/api/jobs/{quote(job_id, safe='')}/retry")["job"]

    def wait(self, job_id: str, *, timeout: float = 900, on_progress: OnProgress | None = None) -> Json:
        """Wait until a job completes and return it. Raises ``JobFailedError`` if it does not."""
        deadline = time.monotonic() + timeout
        delay = 0.5
        while True:
            job: Json = self.job(job_id, result=False)["job"]
            if on_progress:
                on_progress(job)
            if job["status"] == "COMPLETED":
                return job
            if job["status"] in ("FAILED", "CANCELLED"):
                raise JobFailedError(job)
            left = deadline - time.monotonic()
            if left <= 0:
                raise WaitTimeoutError(job)
            time.sleep(min(delay, left))
            delay = min(delay * 1.3, 3.0)

    # Internals

    def _run(
        self, operation: str, inputs: Json, file: File | None, document_id: str | None,
        timeout: float, on_progress: OnProgress | None,
    ) -> Completed:
        if file is not None and document_id is None:
            document_id, job = self._create(file, operation, inputs, None)
        elif document_id is not None and file is None:
            job = self._json("POST", "/api/jobs", body={"documentId": document_id, "operation": operation, **inputs})["job"]
        else:
            raise ValueError("Pass either file or document_id.")
        return self._finish(document_id, job, timeout, on_progress)

    def _finish(self, document_id: str, job: Json, timeout: float, on_progress: OnProgress | None) -> Completed:
        self.wait(job["id"], timeout=timeout, on_progress=on_progress)
        return Completed(document_id, job["id"], self.job(job["id"])["result"])

    def _create(self, file: File, operation: str, inputs: Json, project_id: str | None) -> tuple[str, Json]:
        if isinstance(file, tuple):
            filename, data = file
        else:
            filename, data = Path(file).name, Path(file).read_bytes()
        ticket = self._json("POST", "/api/uploads/presign", body={"filename": filename, "mimeType": "application/pdf", "sizeBytes": len(data)})
        self._attempt(
            ticket["method"], urljoin(self.base_url, ticket["uploadUrl"]),
            repeatable=True, headers=ticket["headers"], data=data, timeout=600,
        )
        body = {"ticketId": ticket["ticketId"], "operation": operation, **inputs}
        if project_id:
            body["projectId"] = project_id
        # One ticket makes one document, so this is safe to repeat.
        created = self._json("POST", "/api/documents", body=body, repeatable=True)
        return created["document"]["id"], created["job"]

    def _json(self, method: str, path: str, **options: Any) -> Json:
        response = self._request(method, path, **options)
        try:
            return response.json()
        except ValueError as error:
            raise ShadeError(
                f"{self.base_url} did not answer with JSON. Is it a Shade API?", status=response.status_code, code="UNEXPECTED_RESPONSE"
            ) from error

    def _request(
        self, method: str, path: str, *, body: Json | None = None, params: Json | None = None,
        accept: str = "application/json", repeatable: bool = False,
    ) -> requests.Response:
        headers = {"accept": accept}
        if self._api_key:
            headers["authorization"] = f"Bearer {self._api_key}"
        return self._attempt(
            method, self.base_url + path, repeatable=repeatable or method == "GET",
            headers=headers, json=body, params=params, timeout=self._timeout,
        )

    def _attempt(self, method: str, url: str, *, repeatable: bool, **options: Any) -> requests.Response:
        """Send a request. Only ``_request`` adds the API key: a file goes to a signed URL without it."""
        attempt = 0
        while True:
            final = attempt >= self._max_retries
            backoff = min(0.5 * 2**attempt, 8) * random.uniform(0.5, 1)
            attempt += 1
            try:
                response = self._session.request(method, url, allow_redirects=False, **options)
            except requests.RequestException as error:
                if repeatable and not final:
                    time.sleep(backoff)
                    continue
                raise ShadeError(f"Could not reach {self.base_url}.") from error
            if response.status_code < 300:
                return response
            # A rate-limited request was not processed, so any method can be repeated.
            if not final and (response.status_code == 429 or (repeatable and response.status_code in (502, 503, 504))):
                time.sleep(_retry_after(response, backoff))
                continue
            raise _to_error(response)


def _path(document_id: str, *rest: str) -> str:
    return "/".join(["/api/documents", *(quote(part, safe="") for part in (document_id, *rest))])


def _retry_after(response: requests.Response, fallback: float) -> float:
    try:
        return min(float(response.headers["retry-after"]), 60)
    except (KeyError, ValueError):
        return fallback


def _to_error(response: requests.Response) -> ShadeError:
    status = response.status_code
    try:
        error = response.json()["error"]
        return ShadeError(
            error["message"], status=status, code=error["code"], details=error.get("details"), request_id=error.get("requestId")
        )
    except (ValueError, KeyError, TypeError):
        return ShadeError(f"The server answered with HTTP {status}.", status=status, code="UNEXPECTED_RESPONSE")
