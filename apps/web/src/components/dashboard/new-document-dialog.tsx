'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { OPERATIONS, OPERATION_BLURBS, OPERATION_LABELS, type Operation } from '@shade/shared';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, Select } from '@/components/ui/input';
import { IndeterminateBar, Progress } from '@/components/ui/progress';
import { Tabs } from '@/components/ui/tabs';
import { OperationForm } from '@/components/workspace/operation-form';
import { UploadDropzone } from '@/components/workspace/upload-dropzone';
import { projects } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';
import { INITIAL_DRAFT, buildInputs, type OperationDraft } from '@/lib/operation-inputs';
import { uploadAndProcess, type UploadProgress } from '@/lib/upload';

export function NewDocumentDialog({
  open,
  onClose,
  projectId = null,
}: {
  open: boolean;
  onClose: () => void;
  /** Preselected when opened from a project. */
  projectId?: string | null;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New document"
      description="Choose what you need first. The document opens as soon as the file is uploaded."
      size="lg"
      footer={
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
      }
    >
      {/* Mounted per opening, so closing discards the form and stops an upload. */}
      {open ? <UploadForm projectId={projectId} onClose={onClose} /> : null}
    </Dialog>
  );
}

function UploadForm({ projectId, onClose }: { projectId: string | null; onClose: () => void }) {
  const router = useRouter();
  const [operation, setOperation] = useState<Operation>('PARSE');
  const [draft, setDraft] = useState<OperationDraft>(INITIAL_DRAFT);
  const [target, setTarget] = useState(projectId ?? '');
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const projectList = useResource('projects:select', () => projects.list({ limit: 100 }));

  useEffect(() => () => abort.current?.abort(), []);

  const start = async (file: File) => {
    const built = buildInputs(operation, draft);
    if (built.problem !== null) {
      setError(built.problem);
      return;
    }
    const controller = new AbortController();
    abort.current = controller;
    setError(null);
    setUpload({ phase: 'preparing', fraction: 0 });
    try {
      const { document } = await uploadAndProcess({
        file,
        operation,
        projectId: target || null,
        ...built.inputs,
        signal: controller.signal,
        onProgress: setUpload,
      });
      if (controller.signal.aborted) return;
      onClose();
      router.push(`/documents/${document.id}${operation === 'PARSE' ? '' : `?view=${operation.toLowerCase()}`}`);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setUpload(null);
      setError(cause instanceof Error ? cause.message : 'The upload could not be completed.');
    }
  };

  const busy = upload !== null;
  return (
    <div className="space-y-5">
      <fieldset disabled={busy} className="space-y-3">
        <legend className="sr-only">Operation</legend>
        <Tabs
          aria-label="Operation"
          value={operation}
          onValueChange={(next) => {
            setOperation(next);
            setError(null);
          }}
          items={OPERATIONS.map((value) => ({ value, label: OPERATION_LABELS[value], disabled: busy }))}
        />
        <p className="text-[0.8125rem] text-ink-muted">{OPERATION_BLURBS[operation]}</p>
      </fieldset>

      <OperationForm
        operation={operation}
        draft={draft}
        disabled={busy}
        onChange={(patch) => {
          setDraft((previous) => ({ ...previous, ...patch }));
          setError(null);
        }}
      />

      <Field label="Project">
        {({ invalid, ...props }) => (
          <Select
            {...props}
            invalid={invalid}
            value={target}
            disabled={busy}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">No project</option>
            {(projectList.data?.data ?? []).map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </Select>
        )}
      </Field>

      {upload ? <UploadStatus upload={upload} /> : <UploadDropzone compact onFile={(file) => void start(file)} />}
      {error ? (
        <p role="alert" className="text-[0.8125rem] text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function UploadStatus({ upload }: { upload: UploadProgress }) {
  const uploading = upload.phase === 'uploading';
  const percent = Math.round(upload.fraction * 100);
  return (
    <div role="status" className="space-y-2.5 rounded-[var(--radius-card)] border border-line bg-raised p-4">
      <p className="flex justify-between text-[0.8125rem] font-medium text-ink">
        {uploading ? 'Uploading' : upload.phase === 'preparing' ? 'Preparing upload' : 'Starting'}
        {uploading ? <span className="font-mono text-xs tabular-nums text-ink-muted">{percent}%</span> : null}
      </p>
      {uploading ? <Progress value={percent} /> : <IndeterminateBar />}
    </div>
  );
}
