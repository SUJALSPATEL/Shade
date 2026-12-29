# Live Extract evaluation

`services/worker/scripts/evaluate_extract.py` is an explicit live-model tool. It parses local PDFs, calls the provider configured in environment variables, and writes a JSON report. **Do not run it in CI or as part of normal tests.** The implementation work did not execute it or call a paid provider.

## Prepare the corpus

Keep the test corpus in a private local directory. Use one PDF per expected-values entry and stable, non-sensitive test documents. Do not commit private documents or provider credentials.

Create a schema JSON file:

```json
{
  "schemaName": "Invoice",
  "fields": [
    { "name": "invoice_number", "type": "string", "required": true },
    { "name": "total", "type": "number", "required": true },
    { "name": "invoice_date", "type": "date" }
  ]
}
```

Create an expected-values JSON file keyed by the exact PDF filenames:

```json
{
  "invoice-a.pdf": {
    "invoice_number": "INV-2045",
    "total": 1250.5,
    "invoice_date": "2025-12-03"
  }
}
```

Nested schema values use the extraction field paths (for example `party.name` or `items[0].amount`). Expected JSON values should use the normalized types returned by Extract.

## Run deliberately

From the repository root in PowerShell, set provider configuration and explicit model prices. Do not enter a token or price into a tracked file:

```powershell
$env:LLM_PROVIDER = 'anthropic'
$env:LLM_MODEL = 'your-approved-model-id'
$env:LLM_API_KEY = Read-Host 'Provider API key'
$env:MODEL_INPUT_USD_PER_MILLION_TOKENS = 'operator-supplied-input-price'
$env:MODEL_OUTPUT_USD_PER_MILLION_TOKENS = 'operator-supplied-output-price'
python services/worker/scripts/evaluate_extract.py `
  --pdf-dir 'C:\private\shade-corpus' `
  --schema 'C:\private\shade-schema.json' `
  --expected 'C:\private\shade-expected.json' `
  --token-budget 25000 `
  --report 'C:\private\shade-evaluation.json'
Remove-Item Env:LLM_API_KEY
```

`--token-budget` is a strict total reservation cap for the run. Each file is preflighted against an upper bound based on UTF-8 prompt/schema size, output allowance and bounded provider attempts before its model call. Successful runs subtract the full reservation, even when actual reported usage is lower. If a provider call fails with unknown usage, the script stops and spends the rest of the run's budget rather than risk another call. `MODEL_MAX_TOKENS_PER_JOB`, `MODEL_MAX_OUTPUT_TOKENS_PER_REQUEST`, and `LLM_MAX_RETRIES` must match the intended deployment settings.

The report separates correct verified values, correct inferred values, incorrect values, missing values, correctly unverified values, and incorrectly verified values. It includes actual provider token usage, conservative reserved tokens and actual cost only when both explicit price variables are supplied. No price is inferred. A null token count, or `usage_reliable: false`, means the cost is unknown, not free: the provider reported no usage, the request was resent, or a fallback model took over.

The script does not upload PDFs or write to the API. It parses and sends document content directly to the selected provider, so use only a corpus approved for that provider.
