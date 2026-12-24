"""Score the parse engine against the corpus.

    python -m benchmarks.run                    every document
    python -m benchmarks.run simple contract    a selection
    python -m benchmarks.run --json out.json    also write the raw numbers
"""

from __future__ import annotations

import argparse
import json
import platform
import time

from shade_worker.engine.pipeline import ENGINE_NAME, ENGINE_VERSION, parse_pdf

from . import corpus
from .score import score

COLUMNS = (
    "text_recall", "text_precision", "reading_order", "heading_recall", "heading_precision", "heading_level",
    "block_type", "page_attribution", "box_accuracy", "table_cells", "table_count_error", "figure_recall",
    "form_fields", "furniture_leaks", "ranges_valid",
)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("names", nargs="*", default=None)
    parser.add_argument("--json")
    args = parser.parse_args()
    rows = {}
    for name in args.names or corpus.BUILDERS:
        sample = corpus.load(name)
        started = time.perf_counter()
        result = parse_pdf(sample.pdf, previews=False)
        elapsed = time.perf_counter() - started
        rows[name] = {**score(sample, result), "ms_per_page": round(1000 * elapsed / sample.pages, 1)}
    names = list(rows)
    print(f"{ENGINE_NAME} {ENGINE_VERSION} on {platform.processor() or platform.machine()}, Python {platform.python_version()}\n")
    for start in range(0, len(names), 7):
        group = names[start : start + 7]
        print(f"{'':19}" + "".join(f"{n:>17}" for n in group))
        for column in (*COLUMNS, "ms_per_page"):
            values = [rows[n][column] for n in group]
            print(f"{column:19}" + "".join(f"{'-' if v is None else format(v, '.3f' if column != 'ms_per_page' else '.0f'):>17}" for v in values))
        print()
    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump({"engine": ENGINE_NAME, "version": ENGINE_VERSION, "documents": rows}, handle, indent=2)


if __name__ == "__main__":
    main()
