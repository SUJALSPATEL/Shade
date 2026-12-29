from __future__ import annotations

import io
import json
import urllib.error
from dataclasses import replace

import anthropic
import httpx2
import pytest
from shade_worker.config import Settings
from shade_worker.llm import ProviderError, create_provider
from shade_worker.llm.claude import ClaudeProvider
from shade_worker.llm.openai_compatible import OpenAICompatibleProvider

ASK = {"system": "s", "prompt": "p", "schema": {"type": "object"}, "schema_name": "n"}


def claude(settings: Settings, reply) -> tuple[ClaudeProvider, list[dict]]:
    """The real SDK over a fake transport, so requests are really serialised."""
    seen: list[dict] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append({"body": json.loads(request.content), "beta": request.headers.get("anthropic-beta")})
        return reply(len(seen))

    client = anthropic.Anthropic(api_key="test", max_retries=0, http_client=httpx2.Client(transport=httpx2.MockTransport(handler)))
    return ClaudeProvider(settings, client), seen


def stream(text: str, stop: str = "end_turn") -> httpx2.Response:
    message = {"id": "m", "type": "message", "role": "assistant", "model": "claude-opus-5-6", "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 7, "output_tokens": 1}}
    events = [
        ("message_start", {"message": message}),
        ("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}}),
        ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": text}}),
        ("content_block_stop", {"index": 0}),
        ("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 5}}),
        ("message_stop", {}),
    ]
    body = "".join(f"event: {name}\ndata: {json.dumps({'type': name, **data})}\n\n" for name, data in events)
    return httpx2.Response(200, headers={"content-type": "text/event-stream"}, text=body)


def test_claude_request_and_reply() -> None:
    provider, seen = claude(Settings(), lambda n: stream('{"a": 1}'))
    answer = provider.complete_json(**ASK)
    assert (answer.data, answer.input_tokens, answer.output_tokens) == ({"a": 1}, 7, 5)
    body = seen[0]["body"]
    assert body["model"] == "claude-opus-5-6" and body["fallbacks"] == "default" and body["stream"] is True
    assert body["output_config"]["format"] == {"type": "json_schema", "schema": {"type": "object"}}
    assert not {"temperature", "thinking", "tool_choice"} & body.keys()
    assert "server-side-fallback" in seen[0]["beta"]


def test_claude_does_not_resend_when_the_schema_was_not_met() -> None:
    provider, seen = claude(Settings(), lambda n: stream("{", "schema_enforcement_failed"))
    with pytest.raises(ProviderError):
        provider.complete_json(**ASK)
    assert len(seen) == 1


@pytest.mark.parametrize("stop", ["refusal", "max_tokens", "schema_enforcement_failed"])
def test_claude_never_uses_an_unfinished_answer(stop: str) -> None:
    provider, _ = claude(Settings(), lambda n: stream('{"a": 1}', stop))
    with pytest.raises(ProviderError) as caught:
        provider.complete_json(**ASK)
    assert not caught.value.retryable


@pytest.mark.parametrize(("status", "code", "retryable"), [
    (401, "PROVIDER_NOT_CONFIGURED", False), (404, "PROVIDER_NOT_CONFIGURED", False), (400, "PROVIDER_ERROR", False),
    (429, "PROVIDER_ERROR", True), (529, "PROVIDER_ERROR", True),
])
def test_claude_errors(status: int, code: str, retryable: bool) -> None:
    error = {"type": "error", "error": {"type": "x", "message": "sensitive detail"}}
    provider, _ = claude(Settings(), lambda n: httpx2.Response(status, json=error))
    with pytest.raises(ProviderError) as caught:
        provider.complete_json(**ASK)
    assert (caught.value.code, caught.value.retryable) == (code, retryable)
    assert "sensitive" not in str(caught.value)


def test_claude_leaves_out_fallbacks_where_they_are_unsupported() -> None:
    provider, seen = claude(replace(Settings(), llm_model="claude-haiku-5-5"), lambda n: stream("{}"))
    provider.complete_json(**ASK)
    assert "fallbacks" not in seen[0]["body"]


def test_no_provider_is_a_clear_error() -> None:
    with pytest.raises(ProviderError) as caught:
        create_provider(Settings())
    assert caught.value.code == "PROVIDER_NOT_CONFIGURED"


LOCAL = replace(Settings(), llm_provider="openai-compatible", llm_base_url="http://llm.test/v1", llm_model="local")


def test_openai_compatible_retries_then_succeeds() -> None:
    reply = json.dumps({"model": "local", "choices": [{"finish_reason": "stop", "message": {"content": '{"a": 2}'}}], "usage": {"prompt_tokens": 3, "completion_tokens": 4}}).encode()
    calls = []

    def opener(request, timeout):
        calls.append(request)
        if len(calls) == 1:
            raise urllib.error.HTTPError(request.full_url, 503, "busy", {}, io.BytesIO())
        return io.BytesIO(reply)

    answer = OpenAICompatibleProvider(LOCAL, opener=opener, sleep=lambda s: None).complete_json(**ASK)
    assert (answer.data, answer.input_tokens, len(calls)) == ({"a": 2}, 3, 2)


def test_openai_compatible_marks_missing_usage_unknown() -> None:
    reply = json.dumps({"model": "local", "choices": [{"finish_reason": "stop", "message": {"content": '{"a": 2}'}}]}).encode()
    answer = OpenAICompatibleProvider(LOCAL, opener=lambda request, timeout: io.BytesIO(reply)).complete_json(**ASK)
    assert answer.input_tokens is None and answer.output_tokens is None


def test_openai_compatible_reports_bad_credentials() -> None:
    def opener(request, timeout):
        raise urllib.error.HTTPError(request.full_url, 401, "no", {}, io.BytesIO())

    with pytest.raises(ProviderError) as caught:
        OpenAICompatibleProvider(LOCAL, opener=opener).complete_json(**ASK)
    assert caught.value.code == "PROVIDER_NOT_CONFIGURED"




def test_claude_usage_is_exact_after_one_attempt_and_unknown_after_a_resend() -> None:
    for failures, reliable in ((0, True), (1, False)):
        waiting = iter([529] * failures)

        def handler(request: httpx2.Request, waiting=waiting) -> httpx2.Response:
            return stream("{}") if next(waiting, None) is None else httpx2.Response(529, json={"type": "error", "error": {"type": "overloaded_error", "message": "busy"}}, headers={"retry-after-ms": "1"})

        client = anthropic.Anthropic(api_key="test", max_retries=2, http_client=httpx2.Client(transport=httpx2.MockTransport(handler)))
        assert ClaudeProvider(Settings(), client).complete_json(**ASK).usage_reliable is reliable


def test_claude_usage_is_unknown_after_a_fallback_and_the_extra_attempt_is_reserved() -> None:
    def reply(_: int) -> httpx2.Response:
        plain = stream("{}").text
        spent = {"output_tokens": 5, "iterations": [
            {"type": kind, "model": model, "input_tokens": 7, "output_tokens": 5, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
            for kind, model in (("message", "claude-opus-5-6"), ("fallback_message", "claude-opus-4-8"))
        ]}
        assert '"usage": {"output_tokens": 5}' in plain
        return httpx2.Response(200, headers={"content-type": "text/event-stream"}, text=plain.replace('"usage": {"output_tokens": 5}', f'"usage": {json.dumps(spent)}'))

    provider, _ = claude(Settings(), reply)
    assert provider.fallback_attempts == 1
    assert provider.complete_json(**ASK).usage_reliable is False
