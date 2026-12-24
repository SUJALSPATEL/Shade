"""The document engine: PDF bytes in, canonical document representation out.

    inspect   open the file, reject what cannot be processed, classify each page
    native    glyphs, rules, images and form fields from a digital page
    ocr       text lines with real confidences from a scanned page
    layout    furniture, columns, tables, reading order, block types
    structure headings into sections, tables across pages, stable ids
    render    Markdown profiles, with the character range of every block
    pipeline  runs the above page by page

Nothing here knows about queues, HTTP or storage.
"""
