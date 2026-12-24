# 3. Every extracted value needs evidence

Status: accepted

**Context.** Language models sometimes state values a document does not contain. Self-reported confidence does not reveal this.

**Decision.** The model quotes the passage for each value. The worker checks the quote against the parsed text and records a status. Values without a real passage are withheld from `data` and listed with the reason. There is no confidence number.

**Consequences.** An invented quote cannot pass. A real quote with a wrong reading of it can: it is marked `inferred` when the value is not in the passage as written. Asking for quotes costs output tokens. Providers sit behind one small interface; the adapters for Claude and OpenAI-compatible servers were tested only against stand-ins, never a live model.
