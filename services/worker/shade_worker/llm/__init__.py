"""Language-model access, behind one small interface.

Only extraction and classification use a model. Parsing, sections and search
never do, so a deployment without a provider loses those two features only.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol

from ..config import Settings


class ProviderError(Exception):
    def __init__(self, message: str, *, code: str = "PROVIDER_ERROR", retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable


@dataclass(frozen=True, slots=True)
class Completion:
    data: dict[str, Any]
    #: The model that answered, which a fallback can make differ from the one asked.
    model: str
    input_tokens: int | None
    output_tokens: int | None
    #: False when provider-internal retries may have incurred unreported usage.
    usage_reliable: bool = True


class LLMProvider(Protocol):
    name: str

    def complete_json(
        self, *, system: str, prompt: str, schema: dict[str, Any], schema_name: str,
        max_output_tokens: int | None = None,
    ) -> Completion:
        """Answer with JSON that follows ``schema``, or raise ``ProviderError``."""
        ...


def create_provider(settings: Settings) -> LLMProvider:
    if settings.llm_provider == "anthropic":
        from .claude import ClaudeProvider

        return ClaudeProvider(settings)
    if settings.llm_provider == "openai-compatible":
        from .openai_compatible import OpenAICompatibleProvider

        return OpenAICompatibleProvider(settings)
    raise ProviderError(
        "This feature needs a language model and none is configured. Set LLM_PROVIDER on the worker.",
        code="PROVIDER_NOT_CONFIGURED",
    )
