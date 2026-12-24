# Shade worker

Takes jobs from Redis, reads the PDF from file storage, and writes results back. It has no database access and no HTTP port: it reports to the API, which owns every job. See [the architecture](../../docs/ARCHITECTURE.md).

```sh
python -m shade_worker           # consume jobs
python -m shade_worker --check   # check configuration, Redis and storage, then exit
python -m shade_worker --once    # take at most one job, then exit
python -m shade_worker --stdin   # run the job envelope on standard input, without Redis
```

- `shade_worker/engine`: PDF to blocks. No knowledge of jobs or storage.
- `shade_worker/extraction`: schema-driven extraction and the check of each value against the document.
- `shade_worker/llm`: model providers.
- `shade_worker/runtime.py`: processes, leases, timeouts and shutdown.
- `benchmarks`: a generated corpus with known answers. Not part of the runtime.

Each consumer is a separate process, because PDFium is not thread-safe and a crash in native code must not take other jobs with it. Allow about 500 MB of memory for each one that runs OCR.
