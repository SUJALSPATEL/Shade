"""Worker configuration, from environment variables only."""

from __future__ import annotations

import os
import re
import socket
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

__all__ = ["ConfigError", "Settings"]


def _repo_root() -> Path:
    """The repository in a checkout; the working directory when installed elsewhere, as in the container."""
    for parent in Path(__file__).resolve().parents:
        if (parent / "package.json").is_file():
            return parent
    return Path.cwd()


_REPO_ROOT = _repo_root()


def _load_env_file(path: Path, environment: Any = os.environ) -> None:
    """Load simple KEY=VALUE entries without replacing real environment values."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        value = line.strip()
        if not value or value.startswith("#"):
            continue
        if value.startswith("export "):
            value = value[7:].lstrip()
        key, separator, raw = value.partition("=")
        if not separator or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key.strip()):
            continue
        key = key.strip()
        raw = raw.strip()
        if len(raw) >= 2 and raw[0] in "'\"" and raw[-1] == raw[0]:
            raw = raw[1:-1]
        else:
            raw = re.sub(r"\s+#.*$", "", raw).strip()
        environment.setdefault(key, raw)


class ConfigError(ValueError):
    pass


def _storage_root(value: str) -> Path:
    """Relative roots hang off the repository, as they do in the API.

    Resolving against the working directory gave each process its own private
    store, so the worker could never find what the API had written.
    """
    path = Path(value)
    if path.is_absolute():
        return path
    return (_REPO_ROOT / path).resolve()


@dataclass(frozen=True, slots=True)
class Settings:
    environment: str = "development"
    log_level: str = "INFO"
    worker_id: str = ""

    redis_url: str = "redis://localhost:6379"
    job_queue: str = "shade:jobs"
    poll_timeout_seconds: int = 5
    #: Consumer *processes*. PDFium is not thread-safe, and a crash in native
    #: code must not take other jobs with it.
    concurrency: int = 1

    api_url: str = "http://localhost:4000"
    worker_token: str = "dev-worker-token-replace-me"

    storage_driver: str = "local"
    storage_root: Path = _REPO_ROOT / ".data" / "storage"
    s3_bucket: str = ""
    s3_region: str = "us-east-1"
    s3_endpoint: str = ""
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""
    s3_force_path_style: bool = False

    max_pages: int = 1000
    max_scanned_pages: int = 50
    max_document_bytes: int = 52_428_800
    job_timeout_seconds: int = 900
    shutdown_grace_seconds: float = 8.0
    ocr_enabled: bool = True
    page_previews: bool = True

    #: "" (extraction disabled), "anthropic" or "openai-compatible".
    llm_provider: str = ""
    llm_model: str = ""
    llm_api_key: str = ""
    llm_base_url: str = ""
    llm_timeout_seconds: float = 120.0
    llm_max_retries: int = 2
    llm_max_tokens_per_job: int = 100_000
    llm_max_output_tokens: int = 4_096

    @property
    def dead_letter_queue(self) -> str:
        return f"{self.job_queue}:rejected"

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        if env is None:
            _load_env_file(_REPO_ROOT / ".env")
        source = os.environ if env is None else env

        def text(name: str, default: str) -> str:
            return source.get(name) or default

        def number(name: str, default: Any, kind: type = int) -> Any:
            raw = source.get(name)
            if not raw:
                return default
            try:
                value = kind(raw)
            except ValueError as exc:
                raise ConfigError(f"{name} must be a number, got {raw!r}") from exc
            if value < 0:
                raise ConfigError(f"{name} must not be negative")
            return value

        def flag(name: str, default: bool) -> bool:
            raw = source.get(name)
            return default if not raw else raw.strip().lower() in ("1", "true", "yes", "on")

        provider = text("LLM_PROVIDER", "").strip().lower()
        if provider not in ("", "anthropic", "openai-compatible"):
            raise ConfigError("LLM_PROVIDER must be empty, 'anthropic' or 'openai-compatible'")
        driver = text("STORAGE_DRIVER", "local")
        if driver not in ("local", "s3"):
            raise ConfigError("STORAGE_DRIVER must be 'local' or 's3'")

        settings = cls(
            environment=text("NODE_ENV", "development"),
            log_level=text("LOG_LEVEL", "info").upper(),
            worker_id=text("WORKER_ID", f"{socket.gethostname()}-{os.getpid()}"),
            redis_url=text("REDIS_URL", cls.__dataclass_fields__["redis_url"].default),
            job_queue=text("SHADE_JOB_QUEUE", "shade:jobs"),
            poll_timeout_seconds=max(1, number("WORKER_POLL_TIMEOUT_SECONDS", 5)),
            concurrency=max(1, number("WORKER_CONCURRENCY", 1)),
            api_url=text("API_INTERNAL_URL", text("API_PUBLIC_URL", "http://localhost:4000")).rstrip("/"),
            worker_token=text("WORKER_SHARED_TOKEN", "dev-worker-token-replace-me"),
            storage_driver=driver,
            storage_root=_storage_root(text("STORAGE_LOCAL_ROOT", "./.data/storage")),
            s3_bucket=text("S3_BUCKET", ""),
            s3_region=text("S3_REGION", "us-east-1"),
            s3_endpoint=text("S3_ENDPOINT", ""),
            s3_access_key_id=text("S3_ACCESS_KEY_ID", ""),
            s3_secret_access_key=text("S3_SECRET_ACCESS_KEY", ""),
            s3_force_path_style=flag("S3_FORCE_PATH_STYLE", False),
            max_pages=number("MAX_DOCUMENT_PAGES", 1000),
            max_scanned_pages=number("MAX_SCANNED_PAGES", 50),
            max_document_bytes=number("MAX_UPLOAD_BYTES", 52_428_800),
            job_timeout_seconds=number("WORKER_JOB_TIMEOUT_SECONDS", 900),
            shutdown_grace_seconds=number("WORKER_SHUTDOWN_GRACE_SECONDS", 8.0, float),
            ocr_enabled=flag("WORKER_OCR", True),
            page_previews=flag("WORKER_PAGE_PREVIEWS", True),
            llm_provider=provider,
            llm_model=text("LLM_MODEL", ""),
            llm_api_key=text("LLM_API_KEY", ""),
            llm_base_url=text("LLM_BASE_URL", "").rstrip("/"),
            llm_timeout_seconds=number("LLM_TIMEOUT_SECONDS", 120.0, float),
            llm_max_retries=number("LLM_MAX_RETRIES", 2),
            llm_max_tokens_per_job=number("MODEL_MAX_TOKENS_PER_JOB", 100_000),
            llm_max_output_tokens=number("MODEL_MAX_OUTPUT_TOKENS_PER_REQUEST", 4_096),
        )
        if settings.llm_max_tokens_per_job < 1 or settings.llm_max_output_tokens < 1:
            raise ConfigError("Model token limits must be greater than zero.")
        if settings.environment == "production" and "replace-me" in settings.worker_token:
            raise ConfigError("WORKER_SHARED_TOKEN still holds the development placeholder.")
        return settings
