"""Shade's processing plane: takes jobs from Redis, reads documents, reports to the API.

``engine``      PDF bytes to the canonical representation (``ir``)
``extraction``  schema-driven extraction, checked against the document
``llm``         model providers, used by extraction and classification only
``processors``  one job's work; ``runtime`` runs it and reports the outcome

The contract with the API is ``packages/shared/src/job-protocol.ts``.
"""

__version__ = "0.2.0"
