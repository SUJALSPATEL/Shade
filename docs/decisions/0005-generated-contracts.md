# 5. Generate the API description from the code

Status: accepted

**Context.** Hand-written API descriptions and SDK types drift from the server.

**Decision.** Request schemas come from the zod validators, response schemas from the TypeScript types. A table lists the operations. The result is committed as `apps/api/openapi.json`, and a test compares it with a fresh build and with the registered routes. The TypeScript SDK bundles the shared types. The Python SDK returns plain dictionaries.

**Consequences.** A route cannot ship undocumented. Response types are checked at compile time, not at run time. Python users get less help from their editor than typed models would give.
