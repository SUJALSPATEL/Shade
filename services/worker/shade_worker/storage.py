"""Object storage shared with the API.

Keys arrive over the wire, so every adapter validates them, and the filesystem
adapter also checks that the resolved path is still inside its root.
"""

from __future__ import annotations

import os
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from .config import Settings


class StorageError(RuntimeError):
    """Raised when a storage operation could not be completed."""


class ObjectMissingError(StorageError):
    """The key does not exist, which a retry will not change."""


class UnsafeStorageKeyError(StorageError):
    """Raised when a storage key tries to escape the configured root."""


@dataclass(frozen=True, slots=True)
class WrittenObject:
    """What a successful write reports back, for the ``ArtifactReport``."""

    storage_key: str
    size_bytes: int
    mime_type: str


class Storage(Protocol):
    """The object store shared with the API. Keys are chosen by the callers."""

    def read(self, key: str) -> bytes: ...

    def write(self, key: str, data: bytes, mime_type: str) -> WrittenObject: ...


# ── Key sanitisation ────────────────────────────────────────────────────────

#: Components that must never appear in a key, whatever the adapter.
_FORBIDDEN_COMPONENTS = frozenset({"", ".", ".."})


def sanitize_storage_key(key: str) -> tuple[str, ...]:
    """Split ``key`` into safe path components or raise.

    Rejects, in order: empty keys, absolute paths, Windows drive/UNC prefixes,
    backslashes (so one key means one thing on every platform), control
    characters, and any ``.``/``..``/empty segment. Returns the components so the
    caller can check them against its own root before touching the filesystem.
    """
    if not key or not key.strip():
        raise UnsafeStorageKeyError("storage key is empty")

    if "\x00" in key or any(ord(ch) < 32 for ch in key):
        raise UnsafeStorageKeyError(f"storage key contains control characters: {key!r}")

    if "\\" in key:
        raise UnsafeStorageKeyError(
            f"storage key must use forward slashes on every platform: {key!r}"
        )

    if key.startswith("/") or (len(key) > 1 and key[1] == ":"):
        raise UnsafeStorageKeyError(f"storage key must be relative: {key!r}")

    components = key.split("/")
    for component in components:
        if component in _FORBIDDEN_COMPONENTS:
            raise UnsafeStorageKeyError(
                f"storage key contains a traversal or empty component: {key!r}"
            )
        if component != component.strip():
            raise UnsafeStorageKeyError(
                f"storage key component has surrounding whitespace: {key!r}"
            )

    return tuple(components)


def _resolve_within_root(root: Path, key: str) -> Path:
    """Resolve ``key`` under ``root``, refusing anything that escapes it.

    The component check above already rejects ``..``, but this second check is
    what actually guarantees containment: it compares the *real* (symlink- and
    ``..``-resolved) target against the real root, so a pre-existing symlink
    inside the storage root cannot be used as an escape hatch either.
    """
    components = sanitize_storage_key(key)
    candidate = root.joinpath(*components)

    real_root = Path(os.path.realpath(root))
    # ``strict=False`` so we can validate a path that does not exist yet.
    real_target = Path(os.path.realpath(candidate))
    if real_target != real_root and real_root not in real_target.parents:
        raise UnsafeStorageKeyError(
            f"storage key {key!r} resolves outside the storage root {str(root)!r}"
        )
    return candidate


# ── Local filesystem adapter ────────────────────────────────────────────────


class LocalStorage:
    """A directory tree shared with the API, for development and single-host use.

    Writes land in a uniquely named sibling and are renamed into place, so a
    killed worker never leaves a half-written artifact and two attempts at one
    key cannot interleave.
    """

    def __init__(self, root: str | os.PathLike[str]) -> None:
        self.root = Path(root)

    def read(self, key: str) -> bytes:
        path = _resolve_within_root(self.root, key)
        try:
            return path.read_bytes()
        except FileNotFoundError as exc:
            raise ObjectMissingError(f"object not found: {key!r}") from exc
        except OSError as exc:
            raise StorageError(f"could not read object {key!r}: {exc}") from exc

    def write(self, key: str, data: bytes, mime_type: str) -> WrittenObject:
        path = _resolve_within_root(self.root, key)
        temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary.write_bytes(data)
            os.replace(temporary, path)
        except OSError as exc:
            temporary.unlink(missing_ok=True)
            raise StorageError(f"could not write object {key!r}: {exc}") from exc
        return WrittenObject(key, len(data), mime_type)


# ── S3-compatible adapter ───────────────────────────────────────────────────


class S3Storage:
    """Any S3-compatible store: Railway Buckets, AWS, Cloudflare R2 or MinIO."""

    def __init__(self, settings: Settings) -> None:
        import boto3
        from botocore.config import Config

        if not settings.s3_bucket:
            raise StorageError("S3_BUCKET is not configured")
        self.bucket = settings.s3_bucket
        self.client = boto3.client(
            "s3",
            region_name=settings.s3_region,
            endpoint_url=settings.s3_endpoint or None,
            # Empty keys fall through to the platform's own credential chain.
            aws_access_key_id=settings.s3_access_key_id or None,
            aws_secret_access_key=settings.s3_secret_access_key or None,
            config=Config(
                # Not "auto": with a custom endpoint, botocore takes that to mean "path".
                s3={"addressing_style": "path" if settings.s3_force_path_style else "virtual"},
                retries={"max_attempts": 4, "mode": "standard"},
                connect_timeout=5, read_timeout=60,
                # Newer default checksums are rejected by several compatible stores.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def read(self, key: str) -> bytes:
        sanitize_storage_key(key)
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            return self.client.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("NoSuchKey", "404", "NotFound"):
                raise ObjectMissingError(f"object not found: {key!r}") from exc
            raise StorageError(f"could not read object {key!r}: {exc}") from exc
        except BotoCoreError as exc:
            raise StorageError(f"could not read object {key!r}: {exc}") from exc

    def write(self, key: str, data: bytes, mime_type: str) -> WrittenObject:
        sanitize_storage_key(key)
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            self.client.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType=mime_type)
        except (BotoCoreError, ClientError) as exc:
            raise StorageError(f"could not write object {key!r}: {exc}") from exc
        return WrittenObject(key, len(data), mime_type)


def create_storage(settings: Settings) -> Storage:
    return S3Storage(settings) if settings.storage_driver == "s3" else LocalStorage(settings.storage_root)
