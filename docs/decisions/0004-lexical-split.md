# 4. Split starts lexical

Status: accepted, to be revisited

**Context.** Split finds passages by description. Embeddings handle synonyms but add a model, an index and either a download or a paid API.

**Decision.** BM25 over blocks, with English stemming, credit for the headings above a block, and a preference for blocks that cover more of the query. It answers directly in the API, with nothing to index.

**Evidence.** On 32 questions about one agreement (`npm run bench:split`), the right passage came first for 1.00 of queries in the document's own words, 0.88 inflected, 0.67 that rely on a heading, and 0.20 of paraphrases.

**Consequences.** Fast (58 ms over 8,400 blocks) and explainable: matched words are returned. It does not find synonyms, and the web app says so. The paraphrase figure is the case for adding embeddings; any candidate has to beat it here without losing the other three.
