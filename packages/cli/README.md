# shade

The command line for Shade, and its MCP server.

```sh
export SHADE_BASE_URL=http://localhost:4000 SHADE_API_KEY=shade_...

shade parse report.pdf                                # Markdown on stdout
shade parse documents.zip --output ./context          # one folder per PDF, plus index.md
shade split report.pdf "termination and notice period"
shade extract invoice.pdf --schema invoice.schema.json
shade classify scan.pdf --class "invoice: a bill" --class contract
```

`parse` takes PDFs, folders and ZIP archives. Archives are unpacked on your computer, with limits on size and count, and only the PDFs in them are sent. Every command that uploads leaves the document in Shade; `--delete` removes it afterwards. Run `shade --help` for all options.

Exit codes: 0 done, 1 something failed, 2 wrong usage.

## MCP

`shade mcp` gives an agent these tools over stdio: `parse_document`, `list_documents`, `get_outline`, `read_section`, `read_pages`, `search_document` and `extract_data`.

```json
{
  "mcpServers": {
    "shade": {
      "command": "npx",
      "args": ["shade", "mcp"],
      "env": { "SHADE_BASE_URL": "http://localhost:4000", "SHADE_API_KEY": "shade_..." }
    }
  }
}
```

## Install

Not on npm yet, and the unscoped name `shade` there belongs to another project: running `npx shade` outside this repository would fetch that one. From this repository:

```sh
npm install && npm run build:packages
npx shade --help                                      # inside the repository
npm pack -w @shade/cli && npm install -g ./shade-cli-0.1.0.tgz   # anywhere
```
