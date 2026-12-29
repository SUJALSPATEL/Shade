from __future__ import annotations

from pathlib import Path

from shade_worker.config import _load_env_file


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
