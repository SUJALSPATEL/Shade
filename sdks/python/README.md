# shade-sdk

Python client for the Shade API. Needs Python 3.10 or later.

```sh
pip install ./sdks/python   # from this repository; not on PyPI yet
```

```python
from pydantic import BaseModel
from shade_sdk import Shade

class Invoice(BaseModel):
    number: str | None
    total: float | None

with Shade(api_key="shade_...", base_url="http://localhost:4000") as shade:
    done = shade.parse("invoice.pdf")
    print(shade.markdown(done.document_id, "agent"))

    for match in shade.search(done.document_id, "payment terms"):
        print(match["page_number"], match["text"])

    found = shade.extract(Invoice, document_id=done.document_id)
    invoice = Invoice.model_validate(found.result["data"])
```

Values the document does not confirm come back as `None`, so make fields optional. `found.result["fields"]` holds the status, page, box and quoted passage for each one.

`api_key` and `base_url` default to `SHADE_API_KEY` and `SHADE_BASE_URL`. `ShadeError` means the API refused the request, `JobFailedError` that the job failed, and `WaitTimeoutError` that it is still running.
