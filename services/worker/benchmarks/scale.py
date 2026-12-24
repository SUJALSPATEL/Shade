"""Time and peak memory on a long generated report.

    python -m benchmarks.scale [pages]
"""

from __future__ import annotations

import ctypes
import sys
import time

from shade_worker.engine.pipeline import parse_pdf

from . import corpus


def peak_megabytes() -> float:
    if sys.platform != "win32":
        import resource

        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("faults", wintypes.DWORD)] + [(n, ctypes.c_size_t) for n in ("peak", "working", "a", "b", "c", "d", "e", "f")]

    counters = Counters(cb=ctypes.sizeof(Counters))
    current = ctypes.windll.kernel32.GetCurrentProcess
    current.restype = wintypes.HANDLE
    query = ctypes.windll.psapi.GetProcessMemoryInfo
    query.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
    query(current(), ctypes.byref(counters), counters.cb)
    return counters.peak / 1_048_576


def main(pages: int) -> None:
    sample = corpus.long_report(pages)
    before = peak_megabytes()
    stored = 0

    def sink(asset) -> None:
        nonlocal stored
        stored += len(asset.data)

    started = time.perf_counter()
    parsed = parse_pdf(sample.pdf, max_pages=pages + 10, sink=sink)
    elapsed = time.perf_counter() - started
    count = len(parsed.pages)
    print(f"{count} pages, {len(parsed.chunks)} blocks: {elapsed:.1f} s, {1000 * elapsed / count:.0f} ms/page, "
          f"peak {peak_megabytes():.0f} MB (before parsing {before:.0f} MB), page images {stored / 1_048_576:.1f} MB")


if __name__ == "__main__":
    main(int(sys.argv[1]) if len(sys.argv) > 1 else 200)
