# Roadmap

In order of value. Each item says how we will know it worked.

1. **Measure Extract and Classify with a live model.** Label 30 or more real documents, and record accuracy, the share of values withheld wrongly, and cost per document. Needs a provider key and a small budget.
2. **Benchmark on real documents.** Add a public set with a licence that allows it, and score it in CI. The generated corpus no longer finds defects in digital layouts.
3. **Search by meaning in Split.** Add embeddings beside BM25. Must raise paraphrases from 0.20 without lowering the other groups.
4. **Images and protected PDFs as input.** Images can use the existing OCR path. Passwords must never be stored or logged.
5. **A model-based parser for difficult pages.** Compare Docling and similar with the current engine on item 2's set, and use one only for pages where it wins.
6. **Office files.** Convert in an isolated container with no network access.
7. **Separate a file into its documents.** A new operation, not a change to Split.
8. **Accounts.** Password reset, email verification, scopes for API keys.
9. **Operations.** Metrics for queue age, job time and failures by code; webhooks when a job ends; scaling workers by queue length.
10. **Publish the packages.** Needs names on npm and PyPI. `shade` is taken on npm.
11. **Next.js 16.** Planned upgrade; the vulnerable dependency it would have fixed is already overridden.
