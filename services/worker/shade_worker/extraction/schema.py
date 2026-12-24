"""The JSON schema a model answers with.

Every leaf becomes a list of *candidates* rather than a nullable value: an empty
list says "not in the document", and two entries expose a disagreement instead
of hiding it. It also avoids union types, which some models limit to a handful
per schema.
"""

from __future__ import annotations

from typing import Any

from ..models import SchemaField

_JSON_TYPES = {"number": "number", "integer": "integer", "boolean": "boolean"}


def answer_schema(fields: list[SchemaField]) -> dict[str, Any]:
    return _object({field.name: _field(field) for field in fields})


def _object(properties: dict[str, Any]) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


def _field(field: SchemaField) -> dict[str, Any]:
    if field.type == "object":
        node = answer_schema(field.fields or [])
    elif field.type == "array<object>":
        node = {"type": "array", "items": answer_schema(field.fields or [])}
    else:
        base = field.type.removeprefix("array<").removesuffix(">")
        value: dict[str, Any] = {"type": _JSON_TYPES.get(base, "string")}
        if base == "enum":
            value["enum"] = field.options or []
        elif base == "date":
            value["description"] = "ISO 8601, YYYY-MM-DD"
        node = {
            "type": "array",
            "items": _object({
                "value": value,
                "block": {"type": "string", "description": "ID of the block the value was read from"},
                "quote": {"type": "string", "description": "The shortest passage of that block, copied exactly, that shows the value"},
            }),
        }
    if field.description:
        node["description"] = field.description
    return node
