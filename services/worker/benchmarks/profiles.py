"""What each Markdown profile costs in tokens, and what it keeps.

    python -m benchmarks.profiles [extra.pdf ...]

Tokens are estimated as words plus punctuation marks, which needs no vendor's
tokenizer. Use the ratios between profiles, not the absolute counts.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from shade_worker.engine.pipeline import parse_pdf
from shade_worker.engine.render import PROFILES, render
from shade_worker.ir import FURNITURE_TYPES

from . import corpus

_TOKEN = re.compile(r"\w{1,6}|[^\w\s]|\n+")
_WORD = re.compile(r"\w+")


def main(paths: list[str]) -> None:
    documents = {n: corpus.load(n).pdf for n in ("simple", "contract", "ruled_tables", "multipage_table", "figures", "booktabs")}
    documents |= {Path(p).name: Path(p).read_bytes() for p in paths}
    print(f"{'document':<20}" + "".join(f"{p:>22}" for p in PROFILES) + "   (tokens, words kept)")
    totals = dict.fromkeys(PROFILES, 0)
    for name, data in documents.items():
        parsed = parse_pdf(data, previews=False)
        # Words of the body; a continued table's repeated header is left out by design.
        words = {w for c in parsed.chunks if c.type not in FURNITURE_TYPES for w in _WORD.findall(c.text)}
        cells = []
        for profile in PROFILES:
            text = render(parsed.chunks, profile)
            tokens = len(_TOKEN.findall(text))
            totals[profile] += tokens
            kept = len(words & set(_WORD.findall(text))) / len(words)
            cells.append(f"{tokens:>13} {kept:>8.1%}")
        print(f"{name:<20}" + "".join(cells))
    base = totals["standard"]
    print(f"{'versus standard':<20}" + "".join(f"{totals[p] / base - 1:>+13.1%}{'':>9}" for p in PROFILES))


if __name__ == "__main__":
    main(sys.argv[1:])
