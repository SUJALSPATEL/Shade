# Shade and LandingAI ADE

ADE's column comes from its public [documentation](https://docs.landing.ai/ade/ade-overview) and [product pages](https://landing.ai/ade/parse/pro), read in December 2026. It was not tested. No accuracy comparison has been made, and this table does not claim one.

| | ADE | Shade |
| --- | --- | --- |
| **Input** | | |
| PDF | Yes, including password-protected | Yes; protected files are refused with a clear message |
| Images | PNG, JPEG, TIFF | No. Scanned pages inside PDFs work |
| Office and spreadsheets | DOCX, PPTX, XLSX, CSV | No |
| Size | Up to 6,000 pages or 1 GB as a job | 1,000 pages and 50 MB by default; tested to 200 pages |
| **Parse** | Vision models | Rules on the PDF's own text, plus OCR |
| Markdown with page, box and character range | Yes, down to words | Yes, down to blocks, lines and table cells |
| Handwriting, formulas, checkboxes in scans | Yes, on its Pro model | No. Form fields in digital PDFs work |
| Descriptions of figures | Yes, with a figure type | No. Figures are saved as images with their captions |
| Confidence | Per word, on one model | OCR text only |
| Languages | Many, including non-Latin scripts | OCR is tested in English; digital text follows the PDF text layer, and Split is primarily suited to English |
| **Extract** | JSON Schema or Pydantic | JSON Schema, Pydantic or a form |
| Source of each value | Yes | Results include evidence and a status; verify values against the source before relying on them |
| Model | Its own | Yours: Claude or any OpenAI-compatible server |
| **Classify** | Per page | Per document |
| **Split** | Separates a file into its documents | Different: finds passages by description. Separating files is not built |
| **Section** (table of contents) | Yes, in preview | Yes |
| **Developers** | | |
| API jobs, API keys | Yes | Yes |
| Python and TypeScript SDK, command line | Yes, published | Yes, not published |
| MCP | For its documentation | For your documents: parse, outline, search, read, extract |
| **Running it** | Hosted, pay per credit | Your own servers. Pages cost only compute; Extract and Classify cost model tokens |

**Where ADE is clearly ahead:** difficult scans, handwriting, figures, file formats, scale and maturity.

**Where Shade differs:** documents stay on your servers when parsing, digital PDFs need no model, extracted values without evidence are never returned as answers, and agents can navigate a document instead of reading all of it.
