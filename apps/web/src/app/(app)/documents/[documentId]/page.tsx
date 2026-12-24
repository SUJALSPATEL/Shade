'use client';

import { use, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { OPERATIONS, type DocumentWithJob, type Operation } from '@shade/shared';
import { DocumentWorkspace } from '@/components/workspace/document-workspace';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, Select } from '@/components/ui/input';
import { Menu } from '@/components/ui/menu';
import { ApiError } from '@shade/shared';
import { documents, projects } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';

/** `?view=extract` opens on that operation. */
export default function DocumentPage({
  params,
  searchParams,
}: {
  params: Promise<{ documentId: string }>;
  searchParams: Promise<{ view?: string }>;
}) {
  const { documentId } = use(params);
  const requested = use(searchParams).view?.toUpperCase();
  const view: Operation = OPERATIONS.find((operation) => operation === requested) ?? 'PARSE';

  return (
    <DocumentWorkspace
      documentId={documentId}
      initialView={view}
      breadcrumb={({ project }) => (
        <Link
          href={project ? `/projects/${project.id}` : '/documents'}
          className="mb-1 inline-block text-xs text-ink-muted hover:text-ink"
        >
          {project ? project.name : 'Documents'}
        </Link>
      )}
      actions={({ document }, reload) => <DocumentActions document={document} onChanged={reload} />}
    />
  );
}

function DocumentActions({ document, onChanged }: { document: DocumentWithJob; onChanged: () => void }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<'move' | 'delete' | null>(null);
  return (
    <>
      <Menu
        label="Document actions"
        items={[
          { label: 'Move to project', onSelect: () => setDialog('move') },
          'separator',
          { label: 'Delete document', tone: 'danger', onSelect: () => setDialog('delete') },
        ]}
        trigger={
          <span className="flex h-8 items-center rounded-lg border border-line-strong bg-surface px-3 text-[0.8125rem] font-medium text-ink hover:bg-raised">
            Manage
          </span>
        }
      />
      {dialog === 'move' ? (
        <MoveDialog
          document={document}
          onClose={() => setDialog(null)}
          onMoved={() => {
            setDialog(null);
            onChanged();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={dialog === 'delete'}
        onClose={() => setDialog(null)}
        title="Delete this document?"
        description={`${document.filename} and everything produced from it will be deleted. This cannot be undone.`}
        confirmLabel="Delete document"
        onConfirm={async () => {
          await documents.remove(document.id);
          router.replace('/documents');
        }}
      />
    </>
  );
}

function MoveDialog({
  document,
  onClose,
  onMoved,
}: {
  document: DocumentWithJob;
  onClose: () => void;
  onMoved: () => void;
}) {
  const list = useResource('projects:select', () => projects.list({ limit: 100 }));
  const [target, setTarget] = useState(document.projectId ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const move = async () => {
    setBusy(true);
    try {
      await documents.assignProject(document.id, target || null);
      onMoved();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'The document was not moved. Try again.');
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Move to project"
      size="sm"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={busy} disabled={!list.data} onClick={() => void move()}>
            Move
          </Button>
        </>
      }
    >
      <Field label="Project" error={error}>
        {({ invalid, ...props }) => (
          <Select {...props} invalid={invalid} value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">No project</option>
            {(list.data?.data ?? []).map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </Dialog>
  );
}
