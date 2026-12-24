"""Print what the engine makes of one corpus document: python -m benchmarks.show simple"""
import sys
import time

from shade_worker.engine.pipeline import parse_pdf

from . import corpus

for name in sys.argv[1:]:
    s = corpus.load(name)
    t = time.perf_counter()
    r = parse_pdf(s.pdf, previews=False)
    print(f"===== {name} {time.perf_counter() - t:.2f}s kinds={[p.kind for p in r.pages][:5]} warnings={r.warnings}")
    print(r.markdown[:2600])
