# 2. Parse with pdfplumber, PDFium and RapidOCR

Status: accepted

**Context.** Parsing was a mock. The engine has to run on ordinary CPUs, give exact positions, and allow commercial use.

**Decision.** pdfplumber (MIT) for text, rules and form fields. PDFium through pypdfium2 (BSD/Apache) for validation and rendering. RapidOCR on ONNX Runtime (Apache) for pages without text. Layout, tables, reading order and headings are our own code, about 1,700 lines, measured by a benchmark with known answers.

**Alternatives.** PyMuPDF is faster, but AGPL or a paid licence. Tesseract needs a system install. Docling, Marker, PaddleOCR-VL and similar model-based parsers were **not evaluated**: they download hundreds of megabytes to several gigabytes and are slow without a GPU. A cloud API or vision model would send every page to a third party and charge for it.

**Consequences.** Digital text is read from the PDF text layer, while scans use OCR when enabled. Layout reconstruction can lose or misplace content on unusual, damaged or cropped pages, so parser warnings and source review matter. Rules based on geometry are weaker than learned models on unusual layouts, handwriting and poor scans. The output format does not depend on the engine, so a model-based one can be added for the pages that need it.
