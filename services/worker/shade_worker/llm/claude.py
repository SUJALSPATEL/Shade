"""Claude, through the official SDK."""

from __future__ import annotations

import json
import logging
from typing import Any

import anthropic

from ..config import Settings
from . import Completion, ProviderError

logger = logging.getLogger(__name__)

DEFAULT_MODEL = "claude-opus-5-6"
_FALLBACK_BETA = "server-side-fallback-2026-07-01"
#: Models that accept the server-side ``fallbacks`` parameter.
_FALLBACK_MODELS = (
    "claude-opus-5", "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6",
    "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2",
)


class ClaudeProvider:
    name = "anthropic"

    def __init__(self, settings: Settings, client: Any | None = None) -> None:
        self.model = settings.llm_model or DEFAULT_MODEL
        # A gateway at a custom address may not know the beta parameter.
        self._fallback = self.model in _FALLBACK_MODELS and not settings.llm_base_url
        #: A decline is billed apart from the answer of the model that takes over.
        self.fallback_attempts = int(self._fallback)
        # Without an explicit key the SDK resolves its own (environment or profile).
        self._client = client or anthropic.Anthropic(
            api_key=settings.llm_api_key or None, base_url=settings.llm_base_url or None,
            timeout=settings.llm_timeout_seconds, max_retries=settings.llm_max_retries,
        )

    def complete_json(
        self, *, system: str, prompt: str, schema: dict[str, Any], schema_name: str,
        max_output_tokens: int | None = None,
    ) -> Completion:
        request: dict[str, Any] = {
            "model": self.model, "system": system,
            "max_tokens": max_output_tokens or 4_096,  # thinking counts towards this too
            "messages": [{"role": "user", "content": prompt}],
            "output_config": {"format": {"type": "json_schema", "schema": schema}},
        }
        if self._fallback:
            # A safety refusal is retried on the model Anthropic recommends.
            request |= {"fallbacks": "default", "betas": [_FALLBACK_BETA]}
        message, resent = self._send(request)
        spent_in = message.usage.input_tokens + (message.usage.cache_read_input_tokens or 0) + (message.usage.cache_creation_input_tokens or 0)
        spent_out = message.usage.output_tokens
        # Those totals leave out a model that declined, and the one that took over
        # has its own prices, so neither case can be costed from them.
        fell_back = any(entry.type == "fallback_message" for entry in message.usage.iterations or [])

        if message.stop_reason == "refusal":
            raise ProviderError("The model declined to process this document.")
        if message.stop_reason == "max_tokens":
            raise ProviderError("The answer was too long for the model. Use fewer fields or a smaller document.")
        if message.stop_reason != "end_turn":
            raise ProviderError("The model's answer did not follow the schema. Simplify it and try again.")
        text = next((b.text for b in reversed(message.content) if b.type == "text"), "")
        try:
            data = json.loads(text)
        except ValueError as exc:
            raise ProviderError("The model returned unreadable JSON.", retryable=True) from exc
        return Completion(data, message.model, spent_in, spent_out, usage_reliable=not (resent or fell_back))

    def _send(self, request: dict[str, Any]) -> tuple[Any, bool]:
        """The finished message, and whether the SDK had to send it more than once."""
        try:
            with self._client.beta.messages.stream(**request) as stream:
                resent = stream.response.request.headers.get("x-stainless-retry-count") != "0"
                return stream.get_final_message(), resent
        except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as exc:
            raise ProviderError("The model provider rejected this worker's credentials.", code="PROVIDER_NOT_CONFIGURED") from exc
        except anthropic.NotFoundError as exc:
            raise ProviderError(f"The model {self.model!r} is not available.", code="PROVIDER_NOT_CONFIGURED") from exc
        except anthropic.BadRequestError as exc:
            logger.warning("llm.rejected request_id=%s status=400 type=%s", exc.request_id, getattr(exc, "type", None))
            raise ProviderError("The model provider rejected the request; the schema may be too complex.") from exc
        except anthropic.RateLimitError as exc:
            raise ProviderError("The model provider is rate limiting this worker.", retryable=True) from exc
        except anthropic.APIStatusError as exc:
            raise ProviderError(f"The model provider returned HTTP {exc.status_code}.", retryable=exc.status_code >= 500) from exc
        except anthropic.APIConnectionError as exc:
            raise ProviderError("The model provider could not be reached.", retryable=True) from exc
        except anthropic.AnthropicError as exc:  # no credentials found at all
            raise ProviderError("The model provider has no usable credentials.", code="PROVIDER_NOT_CONFIGURED") from exc
        except (TypeError, ValueError) as exc:
            if "authentication" in str(exc).lower():
                raise ProviderError("The model provider has no usable credentials.", code="PROVIDER_NOT_CONFIGURED") from exc
            raise ProviderError("The model's answer was cut short.", retryable=True) from exc
