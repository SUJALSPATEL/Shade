from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from shade_sdk import JobFailedError, Shade, ShadeError, WaitTimeoutError

PDF = ("report.pdf", b"%PDF-1.7 test")


def job(status: str, **extra: object) -> dict:
    return {"id": "job_12345678", "status": status, "error": None, **extra}


@pytest.fixture
def api():
    """A scripted server. Set ``api.reply(method, path, body) -> (status, json | bytes, headers)``."""

    class Handler(BaseHTTPRequestHandler):
        def handle_any(self) -> None:
            body = self.rfile.read(int(self.headers.get("content-length") or 0))
            server.calls.append((self.command, self.path, self.headers.get("authorization"), body))
            status, payload, headers = (*server.reply(self.command, self.path, body), {})[:3]
            data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
            self.send_response(status)
            for key, value in {"content-length": str(len(data)), **headers}.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_PUT = do_DELETE = handle_any

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.calls = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    server.url = f"http://127.0.0.1:{server.server_port}"
    yield server
    server.shutdown()
    server.server_close()


def flow(result: object):
    polls = iter(["PROCESSING"])

    def reply(method: str, path: str, body: bytes):
        if path == "/api/uploads/presign":
            return 200, {"ticketId": "t1", "uploadUrl": "/upload/t1?signature=s", "method": "PUT", "headers": {"content-type": "application/pdf"}}
        if path.startswith("/upload/"):
            return 201, {}
        if path == "/api/documents":
            return 201, {"document": {"id": "doc_12345678"}, "job": job("QUEUED")}
        if path == "/api/jobs":
            return 202, {"job": job("QUEUED")}
        if path.endswith("result=false"):
            return 200, {"job": job(next(polls, "COMPLETED"))}
        return 200, {"job": job("COMPLETED"), "result": result}

    return reply


def test_parse_uploads_waits_and_keeps_the_key_from_the_upload(api):
    api.reply = flow({"warnings": []})
    seen: list[str] = []
    with Shade("shade_test", api.url) as shade:
        done = shade.parse(PDF, on_progress=lambda update: seen.append(update["status"]))
    assert (done.document_id, done.job_id, done.result) == ("doc_12345678", "job_12345678", {"warnings": []})
    assert seen == ["PROCESSING", "COMPLETED"]
    keys = {path.startswith("/upload/"): key for _, path, key, _ in api.calls}
    assert keys == {True: None, False: "Bearer shade_test"}
    assert next(body for _, path, _, body in api.calls if path.startswith("/upload/")) == PDF[1]


def test_extract_takes_a_pydantic_model(api):
    pydantic = pytest.importorskip("pydantic")

    class Party(pydantic.BaseModel):
        name: str

    class Contract(pydantic.BaseModel):
        parties: list[Party]

    api.reply = flow({"data": {"parties": []}})
    done = Shade("k", api.url).extract(Contract, document_id="doc_12345678")
    assert done.result["data"] == {"parties": []}
    sent = json.loads(api.calls[0][3])
    assert (sent["operation"], sent["extractInput"]["schemaName"]) == ("EXTRACT", "Contract")
    assert sent["extractInput"]["jsonSchema"]["properties"]["parties"]["items"] == {"$ref": "#/$defs/Party"}


def test_extract_and_classify_accept_plain_values(api):
    api.reply = flow({})
    shade = Shade("k", api.url)
    shade.extract([{"name": "total", "type": "number"}], file=PDF)
    assert json.loads(api.calls[2][3])["extractInput"] == {"fields": [{"name": "total", "type": "number"}]}
    api.calls.clear()
    shade.classify({"invoice": "a bill", "other": None}, document_id="doc_12345678")
    assert json.loads(api.calls[0][3])["classifyInput"]["classes"][0] == {"name": "invoice", "description": "a bill"}
    with pytest.raises(ValueError):
        shade.classify(["a", "b"])


def test_failures_and_timeouts(api):
    error = {"code": "PROVIDER_NOT_CONFIGURED", "message": "No model provider is configured."}
    api.reply = lambda *_: (200, {"job": job("FAILED", error=error)})
    shade = Shade("k", api.url)
    with pytest.raises(JobFailedError, match="No model provider") as failed:
        shade.wait("job_12345678")
    assert failed.value.code == "PROVIDER_NOT_CONFIGURED"
    api.reply = lambda *_: (200, {"job": job("PROCESSING")})
    with pytest.raises(WaitTimeoutError):
        shade.wait("job_12345678", timeout=0.05)


@pytest.mark.parametrize(("status", "calls"), [(429, 2), (503, 1)])
def test_only_safe_requests_are_repeated(api, status, calls):
    replies = iter([(status, {"error": {"code": "X", "message": "x"}}, {"retry-after": "0"})])
    api.reply = lambda *_: next(replies, (200, {"job": job("CANCELLED")}))
    shade = Shade("k", api.url)
    if status == 429:
        shade.cancel("job_12345678")
    else:
        with pytest.raises(ShadeError):
            shade.cancel("job_12345678")
    assert len(api.calls) == calls


def test_errors_carry_what_the_api_said(api):
    body = {"error": {"code": "VALIDATION_ERROR", "message": "Not valid.", "details": {"query": "Too short"}, "requestId": "r1"}}
    api.reply = lambda *_: (400, body)
    with pytest.raises(ShadeError) as caught:
        Shade("k", api.url).search("doc_12345678", "")
    error = caught.value
    assert str(error) == "Not valid.\n  query: Too short"
    assert (error.status, error.code, error.details, error.request_id) == (400, "VALIDATION_ERROR", {"query": "Too short"}, "r1")
    api.reply = lambda *_: (200, b"<html>")
    with pytest.raises(ShadeError, match="Is it a Shade API"):
        Shade("k", api.url).document("doc_12345678")
    with pytest.raises(ShadeError) as unreachable:
        Shade("k", "http://127.0.0.1:1", max_retries=0).document("x")
    assert unreachable.value.status == 0


def test_text_and_paths_survive_unusual_characters(api):
    api.reply = lambda *_: (200, "𝒜 é".encode())
    shade = Shade("k", api.url)
    assert shade.markdown("doc_12345678", "agent") == "𝒜 é"
    shade.asset("doc_12345678", "../x y")
    assert api.calls[-1][1] == "/api/documents/doc_12345678/assets/..%2Fx%20y"
