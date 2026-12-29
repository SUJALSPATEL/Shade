"""Deliberate live-model evaluation. Never run as part of the test suite."""

from __future__ import annotations

import argparse
import json
import os
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from shade_worker.config import Settings
from shade_worker.engine.pipeline import parse_pdf
from shade_worker.extraction.service import extract
from shade_worker.llm import ProviderError, create_provider
from shade_worker.models import SchemaField


def _equal(actual: Any, expected: Any) -> bool:
    if isinstance(actual, (int, float)) and isinstance(expected, (int, float)):
        return Decimal(str(actual)) == Decimal(str(expected))
    return actual == expected


def score_fields(fields: list[Any], expected: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    by_path = {field.path: field for field in fields}
    report: dict[str, list[dict[str, Any]]] = {
        "correct": [], "incorrect": [], "missing": [], "correct_inferred": [], "correctly_unverified": [], "incorrectly_verified": [],
    }
    for path, expected_value in expected.items():
        field = by_path.get(path)
        entry = {"path": path, "expected": expected_value, "actual": field.value if field else None,
                 "status": field.status if field else "missing"}
        if field is None or field.status == "missing" or field.value is None:
            report["missing"].append(entry)
        elif _equal(field.value, expected_value) and field.status == "verified":
            report["correct"].append(entry)
        elif _equal(field.value, expected_value) and field.status == "inferred":
            report["correct_inferred"].append(entry)
        elif _equal(field.value, expected_value) and field.status == "unverified":
            report["correctly_unverified"].append(entry)
        else:
            report["incorrect"].append(entry)
            if field.status == "verified" and not _equal(field.value, expected_value):
                report["incorrectly_verified"].append(entry)
    return report


def _price(name: str) -> Decimal | None:
    raw = os.environ.get(name)
    if raw is None:
        return None
    try:
        value = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError(f"{name} must be a decimal USD amount per million tokens") from exc
    if not value.is_finite() or value < 0:
        raise ValueError(f"{name} must be a finite non-negative decimal")
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pdf-dir", type=Path, required=True)
    parser.add_argument("--schema", type=Path, required=True, help="JSON object with schemaName and fields")
    parser.add_argument("--expected", type=Path, required=True, help="JSON object mapping PDF filename to expected field values")
    parser.add_argument("--token-budget", type=int, required=True, help="Hard conservative reservation cap across the whole run")
    parser.add_argument("--report", type=Path, default=Path("extract-evaluation.json"))
    args = parser.parse_args()
    if args.token_budget < 1:
        parser.error("--token-budget must be positive")
    schema_doc = json.loads(args.schema.read_text(encoding="utf-8"))
    expected_by_file = json.loads(args.expected.read_text(encoding="utf-8"))
    fields = [SchemaField.model_validate(item) for item in schema_doc["fields"]]
    schema_name = str(schema_doc["schemaName"])
    settings = Settings.from_env()
    if not settings.llm_provider or not settings.llm_api_key:
        parser.error("Set LLM_PROVIDER and LLM_API_KEY in the environment")
    input_price = _price("MODEL_INPUT_USD_PER_MILLION_TOKENS")
    output_price = _price("MODEL_OUTPUT_USD_PER_MILLION_TOKENS")
    provider = create_provider(settings)
    remaining = args.token_budget
    docs: list[dict[str, Any]] = []
    stop_reason: str | None = None

    for pdf_path in sorted(args.pdf_dir.glob("*.pdf")):
        if pdf_path.name not in expected_by_file:
            continue
        try:
            parsed = parse_pdf(pdf_path.read_bytes(), max_pages=settings.max_pages,
                               max_scanned_pages=settings.max_scanned_pages,
                               ocr_enabled=settings.ocr_enabled, previews=False)
            result = extract(
                parsed.chunks, fields, schema_name, provider, source_warnings=parsed.warnings,
                max_tokens_per_job=min(settings.llm_max_tokens_per_job, remaining),
                max_output_tokens=settings.llm_max_output_tokens,
                provider_attempts=settings.llm_max_retries + 1,
            )
        except ProviderError as exc:
            stop_reason = f"{pdf_path.name}: {exc.code}: {exc}"
            # A provider error may happen after an unknown amount of paid work.
            # Fail closed and do not start another document in this run.
            if exc.code != "MODEL_TOKEN_LIMIT":
                remaining = 0
            break
        reserved = result.usage.reserved_tokens
        if reserved > remaining:
            raise RuntimeError("Internal error: extraction exceeded the remaining hard token budget")
        remaining -= reserved
        scores = score_fields(result.fields, expected_by_file[pdf_path.name])
        actual_cost = None
        if input_price is not None and output_price is not None \
                and result.usage.usage_reliable and result.usage.input_tokens is not None and result.usage.output_tokens is not None:
            actual_cost = str((Decimal(result.usage.input_tokens) * input_price
                               + Decimal(result.usage.output_tokens) * output_price) / Decimal(1_000_000))
        docs.append({"file": pdf_path.name, "scores": scores, "warnings": result.warnings,
                     "usage": {"input_tokens": result.usage.input_tokens, "output_tokens": result.usage.output_tokens,
                               "reserved_tokens": reserved, "usage_reliable": result.usage.usage_reliable,
                               "actual_cost_usd": actual_cost}})

    report = {"token_budget": args.token_budget, "tokens_reserved": args.token_budget - remaining,
              "tokens_remaining": remaining, "stop_reason": stop_reason, "documents": docs}
    args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({"report": str(args.report), "documents": len(docs), "tokens_reserved": report["tokens_reserved"],
                      "tokens_remaining": remaining, "stop_reason": stop_reason}, indent=2))
    return 0 if stop_reason is None else 2


if __name__ == "__main__":
    sys.exit(main())
