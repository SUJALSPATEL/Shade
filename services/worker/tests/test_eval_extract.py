import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

from scripts.evaluate_extract import score_fields


def test_evaluation_report_separates_correct_missing_and_verification_errors() -> None:
    fields = [
        SimpleNamespace(path="amount", value=12.5, status="verified"),
        SimpleNamespace(path="date", value="2025-12-03", status="unverified"),
        SimpleNamespace(path="count", value=9, status="verified"),
    ]
    report = score_fields(fields, {"amount": 12.5, "date": "2025-12-03", "count": 8, "name": "Acme"})
    assert [item["path"] for item in report["correct"]] == ["amount"]
    assert [item["path"] for item in report["correctly_unverified"]] == ["date"]
    assert [item["path"] for item in report["incorrect"]] == ["count"]
    assert [item["path"] for item in report["incorrectly_verified"]] == ["count"]
    assert [item["path"] for item in report["missing"]] == ["name"]


def test_the_documented_command_starts_from_the_repository_root() -> None:
    script = Path(__file__).parents[1] / "scripts" / "evaluate_extract.py"
    done = subprocess.run([sys.executable, str(script), "--help"], cwd=script.parents[3], capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
