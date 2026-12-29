'use client';

import { useEffect, useState } from 'react';
import { ApiError, relativeTime, type ApiKey, type CreateApiKeyResponse } from '@shade/shared';
import { PageHeader } from '@/components/dashboard/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { Field, Input, Select } from '@/components/ui/input';
import { SkeletonRows } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { apiUrl } from '@/lib/api';
import { apiKeys } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';

export default function DevelopersPage() {
  const keys = useResource('api-keys', () => apiKeys.list());
  const [created, setCreated] = useState<CreateApiKeyResponse | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);

  return (
    <>
      <PageHeader title="Developers" description="API keys, and how to process a document from your own code." />
      <div className="max-w-4xl space-y-6 p-4 sm:p-6">
        <Card>
          <CardHeader title="API keys" description="A key can do anything you can do with documents. It cannot manage keys." />
          <CreateKey
            onCreated={(response) => {
              setCreated(response);
              keys.reload();
            }}
          />
          {created ? <NewKey created={created} /> : null}
          {keys.error && !keys.data ? (
            <ErrorState error={keys.error} onRetry={keys.reload} compact />
          ) : !keys.data ? (
            <SkeletonRows rows={2} />
          ) : keys.data.data.length === 0 ? (
            <EmptyState title="No API keys" description="Create one to call Shade from a script, a server or an agent." />
          ) : (
            <ul className="divide-y divide-line border-t border-line">
              {keys.data.data.map((key) => (
                <li key={key.id} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[0.8125rem] font-medium text-ink">{key.name}</p>
                    <p className="font-mono text-xs text-ink-muted">{key.prefix}…</p>
                  </div>
                  <p className="text-xs text-ink-muted">
                    {key.lastUsedAt ? `Used ${relativeTime(key.lastUsedAt)}` : 'Never used'}
                    {key.expiresAt ? `, expires ${new Date(key.expiresAt).toLocaleDateString()}` : ''}
                  </p>
                  <Button variant="danger" size="sm" onClick={() => setRevoking(key)}>
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Quickstart />
      </div>

      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title="Revoke this key?"
        description={`Anything still using ${revoking?.name ?? 'it'} stops working immediately.`}
        confirmLabel="Revoke key"
        onConfirm={async () => {
          if (!revoking) return;
          await apiKeys.revoke(revoking.id);
          if (created?.apiKey.id === revoking.id) setCreated(null);
          keys.reload();
        }}
      />
    </>
  );
}

function CreateKey({ onCreated }: { onCreated: (response: CreateApiKeyResponse) => void }) {
  const [name, setName] = useState('');
  const [days, setDays] = useState('90');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      onCreated(await apiKeys.create({ name: name.trim(), expiresInDays: days ? Number(days) : null }));
      setName('');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'The key was not created. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-wrap items-start gap-3 px-5 py-4"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <Field label="Name" error={error} className="min-w-48 flex-1">
        {({ invalid, ...props }) => (
          <Input
            {...props}
            invalid={invalid}
            value={name}
            maxLength={80}
            placeholder="Invoice importer"
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <Field label="Expires" className="w-36">
        {({ invalid, ...props }) => (
          <Select {...props} invalid={invalid} value={days} onChange={(event) => setDays(event.target.value)}>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In a year</option>
            <option value="">Never</option>
          </Select>
        )}
      </Field>
      <Button type="submit" variant="primary" loading={busy} disabled={!name.trim()} className="mt-[1.625rem]">
        Create key
      </Button>
    </form>
  );
}

function NewKey({ created }: { created: CreateApiKeyResponse }) {
  return (
    <div role="status" className="border-t border-line bg-lime-soft px-5 py-4">
      <p className="text-[0.8125rem] font-medium text-ink">
        Copy {created.apiKey.name} now. It will not be shown again.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 rounded-lg border border-line-strong bg-surface px-3 py-2 font-mono text-xs text-ink wrap-anywhere">
          {created.secret}
        </code>
        <CopyButton value={created.secret} label="Copy key" />
      </div>
    </div>
  );
}

function Quickstart() {
  // The address is only known in the browser, so it is filled in after the first render.
  const [origin, setOrigin] = useState('https://your-shade-server');
  useEffect(() => setOrigin(new URL(apiUrl('/'), window.location.origin).origin), []);

  const steps = [
    {
      title: 'Command line',
      description: 'The CLI is not published to npm yet. These commands work after building and linking the CLI package from the Shade repository.',
      code: `export SHADE_BASE_URL=${origin}
export SHADE_API_KEY=shade_…

shade parse report.pdf
shade parse documents.zip --output ./context`,
    },
    {
      title: 'Agents (MCP)',
      code: `{
  "mcpServers": {
    "shade": {
      "command": "shade",
      "args": ["mcp"],
      "env": { "SHADE_BASE_URL": "${origin}", "SHADE_API_KEY": "shade_…" }
    }
  }
}`,
    },
    {
      title: 'HTTP: upload and parse',
      code: `export SHADE_API_KEY=shade_…

# 1. Reserve an upload
curl -s ${origin}/api/uploads/presign \\
  -H "Authorization: Bearer $SHADE_API_KEY" -H "Content-Type: application/json" \\
  -d "{\\"filename\\":\\"report.pdf\\",\\"mimeType\\":\\"application/pdf\\",\\"sizeBytes\\":$(wc -c < report.pdf)}"

# 2. Send the file to "uploadUrl" from the reply. The URL is signed, so it takes no key
curl -X PUT "$UPLOAD_URL" -H "Content-Type: application/pdf" --data-binary @report.pdf

# 3. Start the job
curl -s ${origin}/api/documents \\
  -H "Authorization: Bearer $SHADE_API_KEY" -H "Content-Type: application/json" \\
  -d "{\\"ticketId\\":\\"$TICKET_ID\\",\\"operation\\":\\"PARSE\\"}"`,
    },
    {
      title: 'HTTP: wait, then read the Markdown',
      code: `curl -s "${origin}/api/jobs/$JOB_ID?result=false" -H "Authorization: Bearer $SHADE_API_KEY"

curl -s "${origin}/api/documents/$DOCUMENT_ID/markdown?profile=agent" \\
  -H "Authorization: Bearer $SHADE_API_KEY" -H "Accept: text/markdown"`,
    },
    {
      title: 'HTTP: find passages',
      code: `curl -s ${origin}/api/split \\
  -H "Authorization: Bearer $SHADE_API_KEY" -H "Content-Type: application/json" \\
  -d "{\\"documentId\\":\\"$DOCUMENT_ID\\",\\"query\\":\\"termination and notice period\\"}"`,
    },
  ];

  return (
    <Card>
      <CardHeader title="Use the API" description="Every screen in Shade calls these same endpoints." />
      <div className="space-y-5 px-5 py-4">
        {steps.map((step) => (
          <section key={step.title}>
            <div className="mb-1.5 flex items-center justify-between">
              <h3 className="text-[0.8125rem] font-medium text-ink">{step.title}</h3>
              <CopyButton value={step.code} variant="ghost" />
            </div>
            {'description' in step ? <p className="mb-2 text-xs leading-relaxed text-ink-muted">{step.description}</p> : null}
            <pre className="overflow-x-auto rounded-lg bg-code p-4 font-mono text-xs leading-relaxed text-code-ink">
              {step.code}
            </pre>
          </section>
        ))}
      </div>
    </Card>
  );
}
