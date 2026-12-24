'use client';

import { useState } from 'react';
import { relativeTime, type ExtractionSchema } from '@shade/shared';
import { PageHeader } from '@/components/dashboard/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { SkeletonRows } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { schemas as schemasApi } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';
import { useSession } from '@/lib/hooks/use-session';

export default function SettingsPage() {
  const { session, signOut } = useSession();
  const saved = useResource('schemas', () => schemasApi.list());
  const [deleting, setDeleting] = useState<ExtractionSchema | null>(null);
  const user = session?.user;

  return (
    <>
      <PageHeader title="Settings" />
      <div className="max-w-3xl space-y-6 p-4 sm:p-6">
        <Card>
          <CardHeader
            title="Account"
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void signOut().then(() => window.location.assign('/'))}
              >
                Sign out
              </Button>
            }
          />
          <dl className="grid grid-cols-[6rem_1fr] gap-y-2 px-5 py-4 text-[0.8125rem]">
            <dt className="text-ink-muted">Name</dt>
            <dd className="text-ink">{user?.name}</dd>
            <dt className="text-ink-muted">Email</dt>
            <dd className="text-ink wrap-anywhere">{user?.email}</dd>
          </dl>
        </Card>

        <Card>
          <CardHeader title="Saved schemas" description="Reusable field lists for Extract. Create one from any document." />
          {saved.error && !saved.data ? (
            <ErrorState error={saved.error} onRetry={saved.reload} compact />
          ) : !saved.data ? (
            <SkeletonRows rows={2} />
          ) : saved.data.data.length === 0 ? (
            <EmptyState title="No saved schemas" description="Open a document, choose Extract, list the fields and save them." />
          ) : (
            <ul className="divide-y divide-line">
              {saved.data.data.map((schema) => (
                <li key={schema.id} className="flex items-center gap-4 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[0.8125rem] font-medium text-ink">{schema.name}</p>
                    <p className="truncate text-xs text-ink-muted">
                      {schema.fields.map((field) => field.name).join(', ')}
                    </p>
                  </div>
                  <span className="text-xs text-ink-muted">Updated {relativeTime(schema.updatedAt)}</span>
                  <Button variant="danger" size="sm" onClick={() => setDeleting(schema)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete this schema?"
        description={`${deleting?.name ?? 'It'} will be removed. Results already extracted with it are kept.`}
        confirmLabel="Delete schema"
        onConfirm={async () => {
          if (!deleting) return;
          await schemasApi.remove(deleting.id);
          saved.reload();
        }}
      />
    </>
  );
}
