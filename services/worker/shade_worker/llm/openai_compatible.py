"""Any server that speaks the OpenAI chat-completions protocol.

For self-hosted models (vLLM, llama.cpp and similar) and other vendors. The
server must support ``response_format`` with a JSON schema.
"""

from __future__ import annotations

import json
import random
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

from ..config import Settings
from . import Completion, ProviderError


class OpenAICompatibleProvider:
    name = "openai-compatible"

    def __init__(self, settings: Settings, *, opener: Callable[..., Any] | None = None, sleep: Callable[[float], None] = time.sleep) -> None:
        if not settings.llm_base_url or not settings.llm_model:
            raise ProviderError("LLM_BASE_URL and LLM_MODEL are required for this provider.", code="PROVIDER_NOT_CONFIGURED")
        self.model = settings.llm_model
        self._settings = settings
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep

    def complete_json(
        self, *, system: str, prompt: str, schema: dict[str, Any], schema_name: str,
        max_output_tokens: int | None = None,
    ) -> Completion:
        reply, attempts = self._post({
            "model": self.model,
            "max_tokens": max_output_tokens or 4_096,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}],
            "response_format": {"type": "json_schema", "json_schema": {"name": schema_name, "strict": True, "schema": schema}},
        })
        try:
            choice = reply["choices"][0]
            if choice.get("finish_reason") == "length":
                raise ProviderError("The answer was too long for the model. Use fewer fields or a smaller document.")
            data = json.loads(choice["message"]["content"])
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise ProviderError("The model returned unreadable JSON.", retryable=True) from exc
        usage = reply.get("usage")
        input_tokens = usage.get("prompt_tokens") if isinstance(usage, dict) else None
        output_tokens = usage.get("completion_tokens") if isinstance(usage, dict) else None
        return Completion(data, reply.get("model") or self.model, input_tokens, output_tokens, usage_reliable=attempts == 1)

    def _post(self, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
        headers = {"Content-Type": "application/json"}
        if self._settings.llm_api_key:
            headers["Authorization"] = f"Bearer {self._settings.llm_api_key}"
        failure = "The model provider could not be reached."
        for attempt in range(self._settings.llm_max_retries + 1):
            if attempt:
                self._sleep(min(20.0, 2.0**attempt) * random.uniform(0.7, 1.3))
            request = urllib.request.Request(  # noqa: S310 - operator-configured URL
                f"{self._settings.llm_base_url}/chat/completions", data=json.dumps(body).encode(), headers=headers, method="POST"
            )
            try:
                with self._open(request, timeout=self._settings.llm_timeout_seconds) as response:
                    return json.loads(response.read()), attempt + 1
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403, 404):
                    raise ProviderError(f"The model provider returned HTTP {exc.code}; check LLM_API_KEY, LLM_BASE_URL and LLM_MODEL.", code="PROVIDER_NOT_CONFIGURED") from exc
                if exc.code < 500 and exc.code != 429:
                    raise ProviderError(f"The model provider rejected the request (HTTP {exc.code}).") from exc
                failure = f"The model provider returned HTTP {exc.code}."
            except (urllib.error.URLError, TimeoutError, OSError):
                failure = "The model provider could not be reached."
            except ValueError:
                failure = "The model provider sent an unreadable response."
        raise ProviderError(failure, retryable=True)
