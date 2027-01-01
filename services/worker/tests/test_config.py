from __future__ import annotations

from pathlib import Path

import pytest
from shade_worker.config import Settings, _load_env_file
from shade_worker.storage import S3Storage


def test_root_env_is_loaded_without_overriding_process_environment(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        "# worker settings\nLLM_PROVIDER=anthropic\nWORKER_SHARED_TOKEN='from-file'\nEXISTING=file-value\n",
        encoding="utf-8",
    )
    environment = {"EXISTING": "real-environment-value"}

    _load_env_file(env_file, environment)

    assert environment == {
        "LLM_PROVIDER": "anthropic",
        "WORKER_SHARED_TOKEN": "from-file",
        "EXISTING": "real-environment-value",
    }


@pytest.mark.parametrize(("path_style", "url"), [
    (None, "https://my-bucket.t3.storageapi.dev/raw/a.pdf"),
    ("false", "https://my-bucket.t3.storageapi.dev/raw/a.pdf"),
    ("true", "https://t3.storageapi.dev/my-bucket/raw/a.pdf"),
])
def test_the_bucket_url_style_follows_the_setting(monkeypatch, path_style, url) -> None:
    for name, value in {
        "STORAGE_DRIVER": "s3", "S3_ENDPOINT": "https://t3.storageapi.dev", "S3_BUCKET": "my-bucket", "S3_REGION": "auto",
        "S3_ACCESS_KEY_ID": "id", "S3_SECRET_ACCESS_KEY": "secret", "WORKER_SHARED_TOKEN": "token",
        "S3_FORCE_PATH_STYLE": path_style,
    }.items():
        monkeypatch.delenv(name, raising=False) if value is None else monkeypatch.setenv(name, value)
    monkeypatch.setattr("shade_worker.config._load_env_file", lambda *_: None)
    client = S3Storage(Settings.from_env()).client
    signed = client.generate_presigned_url("get_object", Params={"Bucket": "my-bucket", "Key": "raw/a.pdf"})
    assert signed.split("?")[0] == url
