from __future__ import annotations

from benchmarks import corpus, score

from shade_worker.engine.pipeline import parse_pdf


def test_scanned_table_is_read_with_measured_confidence() -> None:
    sample = corpus.load("scanned_table")
    parsed = parse_pdf(sample.pdf, previews=False)
    assert [p.kind for p in parsed.pages] == ["scanned"]
    result = score.score(sample, parsed)
    assert result["text_recall"] >= 0.98 and result["table_cells"] >= 0.9
    assert all(0.5 <= c.confidence <= 1 for c in parsed.chunks if c.text)
