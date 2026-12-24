'use client';

import { useState } from 'react';
import { ApiError, type DocumentWithJob } from '@shade/shared';
import { DocumentList } from '@/components/dashboard/document-list';
import { NewDocumentDialog } from '@/components/dashboard/new-document-dialog';
import { PageHeader } from '@/components/dashboard/page-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ErrorState } from '@/components/ui/states';
import { documents as documentsApi } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';

const PAGE_SIZE = 50;

export default function DocumentsPage() {
  const [creating, setCreating] = useState(false);
  const first = useResource('documents:all', () => documentsApi.list({ limit: PAGE_SIZE }));
  const [more, setMore] = useState<{ items: DocumentWithJob[]; cursor: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cursor = more ? more.cursor : (first.data?.nextCursor ?? null);
  const loadMore = async () => {
    if (!cursor) return;
    setBusy(true);
    setError(null);
    try {
      const page = await documentsApi.list({ limit: PAGE_SIZE, cursor });
      setMore((previous) => ({ items: [...(previous?.items ?? []), ...page.data], cursor: page.nextCursor }));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'The next page did not load. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const upload = (
    <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
      New document
    </Button>
  );

  return (
    <>
      <PageHeader title="Documents" description="Everything you have processed, newest first." actions={upload} />
      <div className="p-4 sm:p-6">
        {first.error && !first.data ? (
          <ErrorState error={first.error} onRetry={first.reload} />
        ) : (
          <Card>
            <DocumentList
              documents={[...(first.data?.data ?? []), ...(more?.items ?? [])]}
              isLoading={first.isLoading}
              emptyAction={upload}
            />
          </Card>
        )}
        {error ? (
          <p role="alert" className="mt-4 text-center text-[0.8125rem] text-danger">
            {error}
          </p>
        ) : null}
        {cursor ? (
          <div className="mt-4 text-center">
            <Button variant="secondary" size="sm" loading={busy} onClick={() => void loadMore()}>
              Load more
            </Button>
          </div>
        ) : null}
      </div>
      <NewDocumentDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}
